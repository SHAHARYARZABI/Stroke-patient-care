import os

import gradio as gr
import uvicorn
from fastapi.responses import RedirectResponse

from backend.main import app as fastapi_app


root_endpoint = next(
    route.endpoint
    for route in fastapi_app.routes
    if getattr(route, "path", None) == "/"
)
fastapi_app.add_api_route("/overview", root_endpoint, methods=["GET"])


@fastapi_app.middleware("http")
async def landing_page_root(request, call_next):
    if request.url.path == "/":
        return RedirectResponse(url="/landing", status_code=307)
    return await call_next(request)


with gr.Blocks(title="Stroke Patient") as gradio_app:
    gr.Markdown(
        "## Stroke Patient\n"
        "Open the [Stroke Patient landing page](/landing), "
        "[patient screen](/patient), or [caretaker dashboard](/caretaker)."
    )


gr.mount_gradio_app(fastapi_app, gradio_app, path="/gradio")


if __name__ == "__main__":
    uvicorn.run(
        fastapi_app,
        host="0.0.0.0",
        port=int(os.getenv("PORT", "7860")),
    )
