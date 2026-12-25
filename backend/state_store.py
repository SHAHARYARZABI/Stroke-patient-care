"""In-memory authoritative state store for Stroke Patient.

Keeps the last 50 requests, tracks request lifecycle stages
(created -> delivered -> answered -> closed), computes adaptive
need ordering per Maslow level, and exposes a clean weighted
hourly/recent suggestion scoring hook (advisory only).
"""

from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

MAX_HISTORY = 50

DEFAULT_SETTINGS: Dict[str, Any] = {
    "language": "en",
    "selectionMethod": "blink_scan",
    "faceGesture": "smile",
    "faceThreshold": 0.45,
    "blinkLongMs": 750,
    "gazeDwellMs": 1400,
    "scanSpeedSec": 3,
    "soundEnabled": True,
    "vibrationEnabled": True,
    "adaptiveOrdering": True,
}


class StateStore:
    def __init__(self, needs_path: Path) -> None:
        with needs_path.open("r", encoding="utf-8") as fh:
            self.dataset: Dict[str, Any] = json.load(fh)
        self.needs_by_id: Dict[str, Dict[str, Any]] = {
            item["id"]: item for item in self.dataset["needs"]
        }
        self.level_ids: List[str] = [
            lvl["id"] for lvl in sorted(self.dataset["levels"], key=lambda x: x["order"])
        ]
        self.requests: List[Dict[str, Any]] = []
        self.active_ask: Optional[Dict[str, Any]] = None
        self.usage_counts: Dict[str, int] = {}
        self.feedback_bonus: Dict[str, float] = {}
        self.settings: Dict[str, Any] = dict(DEFAULT_SETTINGS)

    def add_request(self, record: Dict[str, Any]) -> None:
        """Idempotently inserts a request at the top of the rolling 50-item history."""
        if any(r["id"] == record["id"] for r in self.requests):
            return
        self.requests.insert(0, record)
        if len(self.requests) > MAX_HISTORY:
            self.requests = self.requests[:MAX_HISTORY]
        need_id = record.get("needId")
        if need_id:
            self.usage_counts[need_id] = self.usage_counts.get(need_id, 0) + 1

    def find_request(self, request_id: str) -> Optional[Dict[str, Any]]:
        for req in self.requests:
            if req["id"] == request_id:
                return req
        return None

    def mark_open_delivered(self) -> List[Dict[str, Any]]:
        updated: List[Dict[str, Any]] = []
        for req in self.requests:
            if req["stage"] == "created":
                req["stage"] = "delivered"
                updated.append(req)
        return updated

    def update_settings(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        if patch.get("language") in ("en", "ur"):
            self.settings["language"] = patch["language"]
        if patch.get("selectionMethod") in (
            "blink_scan",
            "eye_gaze",
            "face_switch",
            "key_button",
            "pointer_dwell",
            "voice",
        ):
            self.settings["selectionMethod"] = patch["selectionMethod"]
        if patch.get("faceGesture") in ("blink", "brow", "mouth", "smile"):
            self.settings["faceGesture"] = patch["faceGesture"]
        if isinstance(patch.get("faceThreshold"), (int, float)):
            self.settings["faceThreshold"] = max(0.15, min(0.95, float(patch["faceThreshold"])))
        if isinstance(patch.get("blinkLongMs"), (int, float)):
            self.settings["blinkLongMs"] = max(300, min(1800, int(patch["blinkLongMs"])))
        if isinstance(patch.get("gazeDwellMs"), (int, float)):
            self.settings["gazeDwellMs"] = max(700, min(3000, int(patch["gazeDwellMs"])))
        if patch.get("scanSpeedSec") in (2, 3, 4):
            self.settings["scanSpeedSec"] = patch["scanSpeedSec"]
        if isinstance(patch.get("soundEnabled"), bool):
            self.settings["soundEnabled"] = patch["soundEnabled"]
        if isinstance(patch.get("vibrationEnabled"), bool):
            self.settings["vibrationEnabled"] = patch["vibrationEnabled"]
        if isinstance(patch.get("adaptiveOrdering"), bool):
            self.settings["adaptiveOrdering"] = patch["adaptiveOrdering"]
        return dict(self.settings)

    def apply_feedback(self, request_id: str, feedback: Optional[str]) -> Optional[Dict[str, Any]]:
        req = self.find_request(request_id)
        if not req:
            return None
        req["feedback"] = feedback if feedback in ("helpful", "needs_edit") else None
        need_id = req.get("needId")
        if need_id:
            if feedback == "helpful":
                self.feedback_bonus[need_id] = min(5.0, self.feedback_bonus.get(need_id, 0.0) + 1.0)
            elif feedback == "needs_edit":
                self.feedback_bonus[need_id] = max(-2.0, self.feedback_bonus.get(need_id, 0.0) - 0.5)
        return req

    def get_ordered_need_ids(self) -> Dict[str, List[str]]:
        """Frequently used needs surface first after initial requests, preserving safe defaults."""
        result: Dict[str, List[str]] = {}
        for level_id in self.level_ids:
            items = sorted(
                [n for n in self.dataset["needs"] if n["level"] == level_id],
                key=lambda x: x["defaultOrder"],
            )
            total_uses = sum(self.usage_counts.get(n["id"], 0) for n in items)
            if not self.settings.get("adaptiveOrdering", True) or total_uses < 2:
                result[level_id] = [n["id"] for n in items]
            else:
                result[level_id] = [
                    n["id"]
                    for n in sorted(
                        items,
                        key=lambda x: (-self.usage_counts.get(x["id"], 0), x["defaultOrder"]),
                    )
                ]
        return result

    def get_suggested_needs(self, current_hour: Optional[int] = None) -> List[Dict[str, Any]]:
        """Weighted hourly + recency + feedback advisory scoring hook.

        Never auto-sends unconfirmed needs.
        """
        if not self.requests:
            return []
        now = datetime.now(timezone.utc)
        hour = current_hour if current_hour is not None else now.hour
        scores: Dict[str, Dict[str, Any]] = {}

        for req in self.requests:
            need_id = req.get("needId")
            if not need_id or need_id not in self.needs_by_id:
                continue
            try:
                ts = datetime.fromisoformat(req["timestamp"].replace("Z", "+00:00"))
                age_min = max(0.0, (now - ts).total_seconds() / 60.0)
            except ValueError:
                age_min = 60.0
            recency = math.exp(-age_min / 180.0)
            req_hour = int(req.get("hourOfDay", hour))
            diff = min(abs(req_hour - hour), 24 - abs(req_hour - hour))
            hourly_affinity = 1.5 if diff <= 1 else (0.6 if diff <= 2 else 0.0)

            entry = scores.setdefault(
                need_id, {"score": 0.0, "same_hour": 0, "recent": 0}
            )
            entry["score"] += recency * 1.2 + hourly_affinity
            if diff <= 1:
                entry["same_hour"] += 1
            if age_min <= 60:
                entry["recent"] += 1

        ranked: List[Dict[str, Any]] = []
        for need_id, data in scores.items():
            need = self.needs_by_id[need_id]
            freq = self.usage_counts.get(need_id, 0) * 0.5
            bonus = self.feedback_bonus.get(need_id, 0.0) * 0.4
            total = round(data["score"] + freq + bonus, 2)
            reason = "Used frequently this session"
            if data["same_hour"] >= 2:
                reason = "Common around this hour"
            elif data["recent"] >= 1:
                reason = "Requested recently"
            ranked.append(
                {
                    "needId": need_id,
                    "level": need["level"],
                    "score": total,
                    "reason": reason,
                }
            )
        ranked.sort(key=lambda x: -x["score"])
        return ranked[:4]

    def reset(self) -> None:
        self.requests.clear()
        self.active_ask = None
        self.usage_counts.clear()
        self.feedback_bonus.clear()