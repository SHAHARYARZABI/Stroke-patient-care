from __future__ import annotations

import base64

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec


def main() -> None:
    private_key = ec.generate_private_key(ec.SECP256R1())
    private_der = private_key.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    public_bytes = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    private_value = base64.b64encode(private_der).decode("ascii")
    public_value = base64.urlsafe_b64encode(public_bytes).rstrip(b"=").decode("ascii")

    print("# Keep VAPID_PRIVATE_KEY secret. Add these to .env / hosting secrets.")
    print(f"VAPID_PRIVATE_KEY={private_value}")
    print(f"VAPID_PUBLIC_KEY={public_value}")
    print("VAPID_SUBJECT=mailto:your-contact@example.com")


if __name__ == "__main__":
    main()
