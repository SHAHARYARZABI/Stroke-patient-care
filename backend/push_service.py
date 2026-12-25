from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import os
import re
from pathlib import Path
from typing import Any, Dict, List
from urllib.parse import urlsplit

from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pywebpush import WebPushException, webpush

logger = logging.getLogger(__name__)

_ROOM_PATTERN = re.compile(r"^[0-9]{6}$")
_BASE64URL_PATTERN = re.compile(r"^[A-Za-z0-9_-]+$")
_PUSH_SERVICE_HOSTS = (
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
)


def is_valid_push_endpoint(endpoint: Any) -> bool:
    if not isinstance(endpoint, str) or len(endpoint) > 4096:
        return False
    try:
        parsed = urlsplit(endpoint)
        port = parsed.port
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    return (
        parsed.scheme == "https"
        and port in (None, 443)
        and parsed.username is None
        and parsed.password is None
        and not parsed.fragment
        and bool(parsed.path)
        and (
            host == "fcm.googleapis.com"
            or any(host == suffix or host.endswith(f".{suffix}") for suffix in _PUSH_SERVICE_HOSTS)
        )
    )


class PushSubscriptionStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._subscriptions: Dict[str, Dict[str, Any]] = {}
        if self.path.exists():
            self._load()

    def _load(self) -> None:
        with self.path.open("r", encoding="utf-8") as fh:
            records = json.load(fh)
        if not isinstance(records, dict):
            raise ValueError("Push subscription storage must contain a JSON object.")
        for endpoint, record in records.items():
            if (
                not isinstance(record, dict)
                or not isinstance(record.get("room"), str)
                or not _ROOM_PATTERN.fullmatch(record["room"])
            ):
                raise ValueError("Push subscription storage contains an invalid room record.")
            subscription = record.get("subscription")
            self._validate_subscription(subscription)
            if subscription["endpoint"] != endpoint:
                raise ValueError("Push subscription storage endpoint does not match its record.")
        self._subscriptions = records

    @staticmethod
    def _validate_subscription(subscription: Any) -> None:
        if not isinstance(subscription, dict):
            raise ValueError("A push subscription object is required.")
        if len(json.dumps(subscription, separators=(",", ":"))) > 8192:
            raise ValueError("Push subscription is too large.")
        endpoint = subscription.get("endpoint")
        if not is_valid_push_endpoint(endpoint):
            raise ValueError("Push endpoint must use a supported HTTPS push service.")
        keys = subscription.get("keys")
        if not isinstance(keys, dict):
            raise ValueError("Push subscription keys are missing.")
        for key_name, minimum, maximum in (("p256dh", 40, 120), ("auth", 16, 64)):
            value = keys.get(key_name)
            if (
                not isinstance(value, str)
                or not minimum <= len(value) <= maximum
                or not _BASE64URL_PATTERN.fullmatch(value)
            ):
                raise ValueError(f"Push subscription {key_name} key is invalid.")

    def register(self, room: str, subscription: Any) -> None:
        if not isinstance(room, str) or not _ROOM_PATTERN.fullmatch(room):
            raise ValueError("Room code must contain exactly six digits.")
        self._validate_subscription(subscription)
        endpoint = subscription["endpoint"]
        self._subscriptions[endpoint] = {"room": room, "subscription": subscription}
        self._save()

    def remove(self, room: str, endpoint: str) -> bool:
        record = self._subscriptions.get(endpoint)
        if not record or record["room"] != room:
            return False
        del self._subscriptions[endpoint]
        self._save()
        return True

    def for_room(self, room: str) -> List[Dict[str, Any]]:
        return [
            record["subscription"]
            for record in self._subscriptions.values()
            if record["room"] == room
        ]

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path = self.path.with_name(f"{self.path.name}.tmp")
        with temporary_path.open("w", encoding="utf-8") as fh:
            json.dump(self._subscriptions, fh, separators=(",", ":"))
        os.replace(temporary_path, self.path)


class PushService:
    def __init__(
        self,
        subscriptions_path: Path,
        private_key: str | None,
        public_key: str | None,
        subject: str | None,
    ) -> None:
        self.store = PushSubscriptionStore(subscriptions_path)
        self.private_key = private_key
        self.public_key = public_key
        self.subject = subject
        self.enabled = bool(private_key and public_key and subject)
        if self.enabled:
            self._validate_vapid_config()

    def _validate_vapid_config(self) -> None:
        if self.private_key is None or self.public_key is None or self.subject is None:
            raise ValueError("VAPID private key, public key, and subject are required when push is enabled.")
        try:
            private_bytes = base64.b64decode(self.private_key, validate=True)
            padding = "=" * (-len(self.public_key) % 4)
            public_bytes = base64.urlsafe_b64decode(self.public_key + padding)
            private_key = serialization.load_der_private_key(private_bytes, password=None)
        except (ValueError, TypeError, binascii.Error, UnsupportedAlgorithm) as exc:
            raise ValueError("VAPID keys must be valid base64-encoded DER private and public keys.") from exc
        if len(public_bytes) != 65 or public_bytes[0] != 4:
            raise ValueError("VAPID_PUBLIC_KEY must encode an uncompressed P-256 public key.")
        if not isinstance(private_key, ec.EllipticCurvePrivateKey) or private_key.curve.name != "secp256r1":
            raise ValueError("VAPID_PRIVATE_KEY must be a P-256 private key.")
        expected_public_bytes = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.X962,
            format=serialization.PublicFormat.UncompressedPoint,
        )
        if public_bytes != expected_public_bytes:
            raise ValueError("VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY.")
        if not self.subject.startswith(("mailto:", "https://")):
            raise ValueError("VAPID_SUBJECT must be a mailto: address or HTTPS URL.")

    async def notify_room(self, room: str) -> None:
        if not self.enabled:
            return
        subscriptions = self.store.for_room(room)
        if not subscriptions:
            return
        payload = json.dumps({
            "title": "Stroke Patient alert",
            "body": "A patient needs your attention. Open the caretaker dashboard to view the request.",
            "url": f"/caretaker?room={room}",
            "tag": "stroke-patient-alert",
        })
        results = await asyncio.gather(
            *(
                asyncio.to_thread(self._send, subscription, payload)
                for subscription in subscriptions
            ),
            return_exceptions=True,
        )
        for subscription, result in zip(subscriptions, results):
            endpoint = subscription["endpoint"]
            if isinstance(result, WebPushException):
                if result.status_code in (404, 410):
                    if self.store.remove(room, endpoint):
                        logger.info("Removed expired push subscription for room %s.", room)
                else:
                    logger.warning(
                        "Web Push delivery failed for room %s (HTTP %s).",
                        room,
                        result.status_code or "unknown",
                    )
            elif isinstance(result, Exception):
                logger.error(
                    "Unexpected Web Push delivery failure for room %s.",
                    room,
                    exc_info=(type(result), result, result.__traceback__),
                )

    def _send(self, subscription: Dict[str, Any], payload: str) -> None:
        webpush(
            subscription_info=subscription,
            data=payload,
            vapid_private_key=self.private_key,
            vapid_claims={"sub": self.subject},
            headers={"Urgency": "high"},
            ttl=3600,
            timeout=5,
        )
