---
title: Stroke Patient Care
emoji: 🩺
colorFrom: blue
colorTo: indigo
sdk: gradio
app_file: app.py
pinned: false
---

# Stroke Patient Care

FastAPI and WebSocket patient/caretaker communication application.

## Hugging Face Spaces deployment

1. Create a new Hugging Face Space with the Docker SDK.
2. Upload this repository or push it to the Space Git repository.
3. Set the required environment variables under Space Settings > Variables and secrets.
4. Restart the Space after changing secrets.

The container listens on port `7860`, as required by Hugging Face Docker Spaces.

