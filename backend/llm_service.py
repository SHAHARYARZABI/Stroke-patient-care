"""LLM Message Service with strict 6-second timeout and instant template fallback.

Supports:
1. Gemini API online (via GEMINI_API_KEY env var — never exposed to browser)
2. Local Ollama endpoint (via OLLAMA_URL env var)
3. Ready-to-send template fallback from data/needs.json

Prompt rules: short, polite, single simple action, selected language,
urgency & Maslow context, NO medical diagnosis, and NO medicine names.
"""

from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

import httpx

BLOCKED_TERMS = (
    "diagnos",
    "prescription",
    "ibuprofen",
    "paracetamol",
    "panadol",
    "aspirin",
    "amoxicillin",
    "antibiotic",
    "dosage",
    "dose",
    "insulin",
    "warfarin",
)


def _get_timeout_sec() -> float:
    raw = os.getenv("LLM_TIMEOUT_SEC", "6")
    try:
        val = float(raw)
        return max(0.5, min(6.0, val))
    except ValueError:
        return 6.0


def get_provider_status() -> Dict[str, Any]:
    mode = os.getenv("LLM_PROVIDER", "auto").strip().lower()
    if mode not in ("auto", "gemini", "ollama", "template"):
        mode = "auto"
    return {
        "mode": mode,
        "geminiConfigured": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        "ollamaConfigured": bool(os.getenv("OLLAMA_URL", "").strip()),
        "geminiModel": os.getenv("GEMINI_MODEL", "gemini-2.5-flash").strip(),
        "ollamaModel": os.getenv("OLLAMA_MODEL", "llama3.2:1b").strip(),
        "timeoutMs": int(_get_timeout_sec() * 1000),
    }


def _passes_safety_filter(text: str) -> bool:
    cleaned = text.strip()
    if len(cleaned) < 6 or len(cleaned) > 220:
        return False
    lower = cleaned.lower()
    return not any(term in lower for term in BLOCKED_TERMS)


def _build_system_instruction(language: str) -> str:
    lang_label = (
        "Roman Urdu (Latin script Urdu, NOT Arabic script)"
        if language == "ur"
        else "plain English"
    )
    return (
        "You generate a single short assistive message spoken by a stroke patient to their caretaker.\n"
        f"Strict output language: {lang_label}.\n"
        "Rules:\n"
        "1. One short polite sentence (under 18 words).\n"
        "2. Request one clear, simple action only.\n"
        "3. Match urgency tone without causing panic.\n"
        "4. NO medical diagnosis.\n"
        "5. NO medicine or drug names.\n"
        "6. Output only the final message text without quotes or explanations."
    )


def _build_prompt(
    need: Optional[Dict[str, Any]],
    level: str,
    language: str,
    is_something_else: bool,
) -> str:
    if is_something_else or not need:
        return (
            f"Maslow level: {level.replace('_', ' ')}. Urgency: high. "
            "The patient selected 'Something else' and wants the caretaker to ask simple yes/no questions."
        )
    return (
        f"Maslow level: {need['level'].replace('_', ' ')}\n"
        f"Need label: {need['name']['en']} ({need['name']['ur']})\n"
        f"Urgency: {need['urgency']}\n"
        f"Reference template: {need['message'][language]}\n"
        "Generate one polite, concise version obeying every rule."
    )


def _template_message(
    need: Optional[Dict[str, Any]],
    level: str,
    language: str,
    is_something_else: bool,
) -> str:
    if is_something_else or not need:
        if language == "ur":
            return (
                f"Mujhe {level.replace('_', ' ')} ke mutaliq kuch aur kehna hai. "
                "Barah-e-karam haan ya na mein sawal poochein."
            )
        return (
            f"I need something else related to {level.replace('_', ' ')}. "
            "Please come ask me a simple yes or no question."
        )
    return str(need["message"][language])


async def _call_gemini(prompt: str, system_instruction: str, timeout_sec: float) -> str:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("gemini_unconfigured")
    model = os.getenv("GEMINI_MODEL", "gemini-2.5-flash").strip()
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    payload = {
        "system_instruction": {"parts": [{"text": system_instruction}]},
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"maxOutputTokens": 90},
    }
    async with httpx.AsyncClient(timeout=timeout_sec) as client:
        resp = await client.post(url, params={"key": api_key}, json=payload)
        resp.raise_for_status()
        data = resp.json()
    text = (
        data.get("candidates", [{}])[0]
        .get("content", {})
        .get("parts", [{}])[0]
        .get("text", "")
        .strip()
        .strip('"\'')
    )
    if not _passes_safety_filter(text):
        raise RuntimeError("safety_filter_rejected")
    return text


async def _call_ollama(prompt: str, system_instruction: str, timeout_sec: float) -> str:
    base_url = os.getenv("OLLAMA_URL", "").strip()
    if not base_url:
        raise RuntimeError("ollama_unconfigured")
    parsed = urlparse(base_url)
    if parsed.scheme not in ("http", "https"):
        raise RuntimeError("ollama_invalid_url")
    model = os.getenv("OLLAMA_MODEL", "llama3.2:1b").strip()
    endpoint = base_url.rstrip("/") + "/api/generate"
    async with httpx.AsyncClient(timeout=timeout_sec) as client:
        resp = await client.post(
            endpoint,
            json={
                "model": model,
                "system": system_instruction,
                "prompt": prompt,
                "stream": False,
            },
        )
        resp.raise_for_status()
        data = resp.json()
    text = str(data.get("response", "")).strip().strip('"\'')
    if not _passes_safety_filter(text):
        raise RuntimeError("safety_filter_rejected")
    return text


async def generate_assistive_message(
    need: Optional[Dict[str, Any]],
    level: str,
    language: str,
    is_something_else: bool = False,
) -> Dict[str, Any]:
    """Always returns within the strict 6-second timeout budget."""
    started = time.monotonic()
    deadline = _get_timeout_sec()
    mode = os.getenv("LLM_PROVIDER", "auto").strip().lower()
    fallback = _template_message(need, level, language, is_something_else)

    if mode == "template":
        return {
            "message": fallback,
            "source": "template",
            "latencyMs": int((time.monotonic() - started) * 1000),
            "fallbackReason": "template_mode_enabled",
        }

    system_instruction = _build_system_instruction(language)
    prompt = _build_prompt(need, level, language, is_something_else)
    reasons: List[str] = []

    providers = ["gemini"] if mode == "gemini" else ["ollama"] if mode == "ollama" else ["gemini", "ollama"]
    for provider in providers:
        remaining = deadline - (time.monotonic() - started)
        if remaining <= 0.25:
            reasons.append("timeout_budget_exhausted")
            break
        try:
            coro = (
                _call_gemini(prompt, system_instruction, remaining)
                if provider == "gemini"
                else _call_ollama(prompt, system_instruction, remaining)
            )
            text = await asyncio.wait_for(coro, timeout=remaining)
            return {
                "message": text,
                "source": provider,
                "latencyMs": int((time.monotonic() - started) * 1000),
            }
        except Exception as exc:  # noqa: BLE001 — fallback must remain resilient
            reasons.append(f"{provider}:{type(exc).__name__}")

    return {
        "message": fallback,
        "source": "template",
        "latencyMs": int((time.monotonic() - started) * 1000),
        "fallbackReason": "; ".join(reasons) or "provider_unavailable",
    }