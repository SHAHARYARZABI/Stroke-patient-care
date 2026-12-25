"""FastAPI + Uvicorn + WebSockets server for Stroke Patient (FYP Final Submission).

Supports:
- 6-digit private Patient <-> Caretaker room pairing
- Installable PWA manifest.json + Service Worker (sw.js)
- Real-time WebSocket alerts strictly scoped per room
- 6s timeout LLM message generation with safe bilingual template fallback
- Cloud deployment ready (Render / Railway / Docker via $PORT)
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
import os
import re
import secrets
import socket
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.llm_service import generate_assistive_message, get_provider_status
from backend.push_service import PushService, is_valid_push_endpoint
from backend.state_store import StateStore

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_FILE = BASE_DIR / "data" / "needs.json"
PUSH_SUBSCRIPTIONS_FILE = Path(
    os.getenv("PUSH_SUBSCRIPTIONS_FILE", str(BASE_DIR / "data" / "push_subscriptions.json"))
)
FRONTEND_DIR = BASE_DIR / "frontend"

DEFAULT_ROOM = "000000"
MAX_ROOMS = 100
logger = logging.getLogger(__name__)


def _new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_room(raw: Any) -> str:
    digits = re.sub(r"[^0-9]", "", str(raw or ""))
    if len(digits) == 6:
        return digits
    return DEFAULT_ROOM


def _generate_room_code() -> str:
    return f"{secrets.randbelow(900000) + 100000:06d}"


def _get_local_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ip = _get_local_ip()
    port = os.getenv("PORT", "8000")
    print("\n" + "=" * 56)
    print("  Stroke Patient Ready! (Ctrl + Click to open)")
    print(f"  Home      : http://localhost:{port}/")
    print(f"  Patient   : http://localhost:{port}/patient")
    print(f"  Caretaker : http://localhost:{port}/caretaker")
    print(f"  Setup     : http://localhost:{port}/setup")
    print(f"  Mobile    : http://{ip}:{port}/caretaker")
    if not push_service.enabled:
        logger.warning("Background Web Push is disabled; configure the VAPID environment variables.")
    print("=" * 56 + "\n")
    yield


app = FastAPI(
    title="Stroke Patient — Stroke Patient Communication API",
    version="2.0.0",
    lifespan=lifespan,
)
app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")

# Base store used for read-only dataset reference
base_dataset_store = StateStore(DATA_FILE)
rooms: Dict[str, StateStore] = {DEFAULT_ROOM: base_dataset_store}
push_service = PushService(
    PUSH_SUBSCRIPTIONS_FILE,
    os.getenv("VAPID_PRIVATE_KEY"),
    os.getenv("VAPID_PUBLIC_KEY"),
    os.getenv("VAPID_SUBJECT"),
)


def get_store(room_code: str) -> StateStore:
    code = _normalize_room(room_code)
    if code not in rooms:
        if len(rooms) >= MAX_ROOMS:
            # Evict an idle room if capacity reached
            active_rooms = {c["room"] for c in manager.connections}
            evictable = [r for r in rooms if r != DEFAULT_ROOM and r not in active_rooms]
            if evictable:
                del rooms[evictable[0]]
        rooms[code] = StateStore(DATA_FILE)
    return rooms[code]


class ConnectionManager:
    def __init__(self) -> None:
        self.connections: List[Dict[str, Any]] = []

    async def connect(self, ws: WebSocket) -> Dict[str, Any]:
        await ws.accept()
        entry = {"ws": ws, "role": "observer", "room": DEFAULT_ROOM}
        self.connections.append(entry)
        return entry

    def disconnect(self, entry: Dict[str, Any]) -> None:
        if entry in self.connections:
            self.connections.remove(entry)

    def presence(self, room_code: str) -> Dict[str, int]:
        code = _normalize_room(room_code)
        scoped = [c for c in self.connections if c["room"] == code]
        return {
            "patientCount": sum(1 for c in scoped if c["role"] == "patient"),
            "caretakerCount": sum(1 for c in scoped if c["role"] == "caretaker"),
            "setupCount": sum(1 for c in scoped if c["role"] == "setup"),
        }

    async def broadcast_room(self, room_code: str, payload: Dict[str, Any]) -> None:
        code = _normalize_room(room_code)
        stale: List[Dict[str, Any]] = []
        for entry in self.connections:
            if entry["room"] != code:
                continue
            try:
                await entry["ws"].send_json(payload)
            except Exception:  # noqa: BLE001
                stale.append(entry)
        for s in stale:
            self.disconnect(s)


manager = ConnectionManager()


def _sync_payload(room_code: str) -> Dict[str, Any]:
    code = _normalize_room(room_code)
    store = get_store(code)
    return {
        "type": "sync",
        "room": code,
        "requests": store.requests,
        "activeAsk": store.active_ask,
        "usageCounts": store.usage_counts,
        "orderedNeedIds": store.get_ordered_need_ids(),
        "suggestions": store.get_suggested_needs(),
        "presence": manager.presence(code),
        "providerStatus": get_provider_status(),
        "settings": store.settings,
        "historyCount": len(store.requests),
        "totalHistoryLimit": 50,
    }


@app.get("/")
async def index_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/landing")
async def landing_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "landing.html")


@app.get("/patient")
async def patient_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "patient.html")


@app.get("/caretaker")
async def caretaker_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "caretaker.html")


@app.get("/setup")
async def setup_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "setup.html")


@app.get("/manifest.json")
async def manifest_file() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/sw.js")
async def service_worker_file() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "sw.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/"},
    )


@app.get("/api/health")
async def health() -> Dict[str, Any]:
    return {
        "ok": True,
        "roomsActive": len(rooms),
        "providerStatus": get_provider_status(),
    }


@app.get("/api/needs")
async def get_needs() -> Dict[str, Any]:
    return base_dataset_store.dataset


@app.get("/api/push/config")
async def get_push_config() -> Dict[str, Any]:
    return {
        "enabled": push_service.enabled,
        "publicKey": push_service.public_key if push_service.enabled else None,
    }


@app.post("/api/push/subscribe")
async def subscribe_push(body: Dict[str, Any]) -> Dict[str, bool]:
    if not push_service.enabled:
        raise HTTPException(status_code=503, detail="Background push is not configured.")
    room = body.get("room")
    if not isinstance(room, str) or not re.fullmatch(r"[0-9]{6}", room):
        raise HTTPException(status_code=422, detail="Room code must contain exactly six digits.")
    try:
        push_service.store.register(room, body.get("subscription"))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"ok": True}


@app.delete("/api/push/subscribe")
async def unsubscribe_push(body: Dict[str, Any]) -> Dict[str, bool]:
    room = body.get("room")
    endpoint = body.get("endpoint")
    if not isinstance(room, str) or not re.fullmatch(r"[0-9]{6}", room):
        raise HTTPException(status_code=422, detail="Room code must contain exactly six digits.")
    if not is_valid_push_endpoint(endpoint):
        raise HTTPException(status_code=422, detail="Push endpoint is invalid.")
    removed = push_service.store.remove(room, endpoint)
    return {"ok": True, "removed": removed}


@app.post("/api/room/new")
@app.get("/api/room/new")
async def new_room() -> Dict[str, Any]:
    code = _generate_room_code()
    while code in rooms:
        code = _generate_room_code()
    get_store(code)
    return {"room": code}


@app.get("/api/state")
async def get_state(room: str = Query(DEFAULT_ROOM)) -> Dict[str, Any]:
    return _sync_payload(room)


@app.post("/api/order/reset")
async def reset_order(room: str = Query(DEFAULT_ROOM)) -> Dict[str, Any]:
    code = _normalize_room(room)
    store = get_store(code)
    store.reset()
    await manager.broadcast_room(
        code,
        {
            "type": "order:reset",
            "room": code,
            "usageCounts": store.usage_counts,
            "orderedNeedIds": store.get_ordered_need_ids(),
            "suggestions": store.get_suggested_needs(),
            "requests": store.requests,
            "historyCount": 0,
        },
    )
    return {"ok": True, "room": code}


@app.post("/api/requests/preview-llm")
async def preview_llm(body: Dict[str, Any]) -> Dict[str, Any]:
    need_id = str(body.get("needId", "phys_water"))
    language = "ur" if body.get("language") == "ur" else "en"
    is_else = bool(body.get("isSomethingElse", False))
    need = base_dataset_store.needs_by_id.get(need_id)
    if not need and not is_else:
        raise HTTPException(status_code=400, detail="Unknown needId")
    return await generate_assistive_message(
        need=need,
        level=(need["level"] if need else "physiological"),
        language=language,
        is_something_else=is_else,
    )


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    entry = await manager.connect(ws)
    try:
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            msg_type = msg.get("type")

            if msg_type == "join":
                old_room = entry["room"]
                role = msg.get("role")
                if role in ("patient", "caretaker", "setup"):
                    entry["role"] = role
                if "room" in msg:
                    entry["room"] = _normalize_room(msg.get("room"))
                room_code = entry["room"]
                store = get_store(room_code)
                if entry["role"] == "caretaker":
                    for req in store.mark_open_delivered():
                        await manager.broadcast_room(
                            room_code,
                            {
                                "type": "request:update",
                                "request": req,
                                "suggestions": store.get_suggested_needs(),
                            },
                        )
                await ws.send_json(_sync_payload(room_code))
                await manager.broadcast_room(
                    room_code, {"type": "presence", "presence": manager.presence(room_code)}
                )
                if old_room != room_code:
                    await manager.broadcast_room(
                        old_room, {"type": "presence", "presence": manager.presence(old_room)}
                    )

            elif msg_type == "request":
                room_code = entry["room"]
                store = get_store(room_code)
                language = "ur" if msg.get("language") == "ur" else store.settings["language"]
                method = msg.get("selectionMethod") or store.settings["selectionMethod"]
                is_else = bool(msg.get("isSomethingElse", False))
                need_id = msg.get("needId")
                need = store.needs_by_id.get(need_id) if isinstance(need_id, str) else None
                level = need["level"] if need else str(msg.get("level", "physiological"))
                if not need and not is_else:
                    await ws.send_json({"type": "error", "message": "Unknown need requested."})
                    continue

                llm = await generate_assistive_message(
                    need=need,
                    level=level,
                    language=language,
                    is_something_else=is_else,
                )
                now = datetime.now(timezone.utc)
                record = {
                    "id": _new_id("req"),
                    "type": "ask" if is_else else "request",
                    "needId": need["id"] if need else None,
                    "level": level,
                    "needName": need["name"] if need else {"en": "Something Else", "ur": "Kuch Aur"},
                    "urgency": need["urgency"] if need else "high",
                    "isSomethingElse": is_else,
                    "language": language,
                    "selectionMethod": method,
                    "message": llm["message"],
                    "source": llm["source"],
                    "latencyMs": llm["latencyMs"],
                    "fallbackReason": llm.get("fallbackReason"),
                    "stage": "delivered" if manager.presence(room_code)["caretakerCount"] > 0 else "created",
                    "timestamp": now.isoformat(),
                    "hourOfDay": now.hour,
                    "replies": need["replies"][language] if need else None,
                    "replySent": None,
                    "askPrompt": None,
                    "feedback": None,
                }
                store.add_request(record)
                await manager.broadcast_room(
                    room_code,
                    {
                        "type": "request:new",
                        "room": room_code,
                        "request": record,
                        "usageCounts": store.usage_counts,
                        "orderedNeedIds": store.get_ordered_need_ids(),
                        "suggestions": store.get_suggested_needs(),
                        "historyCount": len(store.requests),
                    },
                )
                await push_service.notify_room(room_code)

            elif msg_type == "ask":
                room_code = entry["room"]
                store = get_store(room_code)
                question = str(msg.get("question", "")).strip()[:220]
                if not question:
                    continue
                language = "ur" if msg.get("language") == "ur" else store.settings["language"]
                request_id = msg.get("requestId")
                ask_id = _new_id("ask")
                ask = {
                    "askId": ask_id,
                    "requestId": request_id,
                    "question": question,
                    "language": language,
                    "timestamp": _now_iso(),
                    "answer": None,
                }
                store.active_ask = ask
                updated_req = None
                if isinstance(request_id, str):
                    existing = store.find_request(request_id)
                    if existing:
                        existing["askPrompt"] = {
                            "askId": ask_id,
                            "question": question,
                            "answer": None,
                            "answeredAt": None,
                        }
                        updated_req = existing
                await manager.broadcast_room(
                    room_code, {"type": "ask:new", "ask": ask, "request": updated_req}
                )

            elif msg_type == "answer":
                room_code = entry["room"]
                store = get_store(room_code)
                val = msg.get("value")
                if val not in ("yes", "no"):
                    continue
                active = store.active_ask or {}
                ask_id = msg.get("askId") or active.get("askId") or _new_id("ask")
                request_id = active.get("requestId") or msg.get("requestId")
                store.active_ask = None
                resolved = {
                    "askId": ask_id,
                    "requestId": request_id,
                    "question": active.get("question", "Question"),
                    "answer": val,
                }
                updated_req = None
                if isinstance(request_id, str):
                    existing = store.find_request(request_id)
                    if existing:
                        existing["askPrompt"] = {
                            "askId": ask_id,
                            "question": (existing.get("askPrompt") or {}).get("question", resolved["question"]),
                            "answer": val,
                            "answeredAt": _now_iso(),
                        }
                        existing["stage"] = "answered"
                        updated_req = existing
                await manager.broadcast_room(
                    room_code, {"type": "answer:new", "ask": resolved, "request": updated_req}
                )

            elif msg_type == "reply":
                room_code = entry["room"]
                store = get_store(room_code)
                request_id = str(msg.get("requestId", ""))
                reply_text = str(msg.get("replyText", "")).strip()[:220]
                existing = store.find_request(request_id)
                if not existing or not reply_text:
                    continue
                ts = _now_iso()
                existing["replySent"] = {
                    "text": reply_text,
                    "timestamp": ts,
                    "caretakerLabel": "Caretaker",
                }
                existing["stage"] = "closed" if msg.get("closeRequest") else "answered"
                await manager.broadcast_room(
                    room_code,
                    {"type": "reply:new", "request": existing, "replyText": reply_text, "timestamp": ts},
                )

            elif msg_type == "request:close":
                room_code = entry["room"]
                store = get_store(room_code)
                existing = store.find_request(str(msg.get("requestId", "")))
                if existing:
                    existing["stage"] = "closed"
                    await manager.broadcast_room(
                        room_code,
                        {
                            "type": "request:update",
                            "request": existing,
                            "suggestions": store.get_suggested_needs(),
                        },
                    )

            elif msg_type == "request:feedback":
                room_code = entry["room"]
                store = get_store(room_code)
                updated = store.apply_feedback(str(msg.get("requestId", "")), msg.get("feedback"))
                if updated:
                    await manager.broadcast_room(
                        room_code,
                        {
                            "type": "request:update",
                            "request": updated,
                            "suggestions": store.get_suggested_needs(),
                        },
                    )

            elif msg_type == "settings:update":
                room_code = entry["room"]
                store = get_store(room_code)
                patch = msg.get("settings")
                if isinstance(patch, dict):
                    updated_settings = store.update_settings(patch)
                    await manager.broadcast_room(
                        room_code, {"type": "settings:update", "settings": updated_settings}
                    )

            elif msg_type == "order:reset":
                room_code = entry["room"]
                store = get_store(room_code)
                store.reset()
                await manager.broadcast_room(
                    room_code,
                    {
                        "type": "order:reset",
                        "room": room_code,
                        "usageCounts": store.usage_counts,
                        "orderedNeedIds": store.get_ordered_need_ids(),
                        "suggestions": store.get_suggested_needs(),
                        "requests": store.requests,
                        "historyCount": 0,
                    },
                )

    except WebSocketDisconnect:
        old_room = entry["room"]
        manager.disconnect(entry)
        await manager.broadcast_room(
            old_room, {"type": "presence", "presence": manager.presence(old_room)}
        )