---
name: image-generation
description: Generate project image assets, wire them into code, and verify them in the browser.
---

# Image Generation

Use `generate_image` when the task needs a real visual asset instead of a CSS placeholder or an inline SVG.

## Workflow

1. Decide the asset's role, visual style, dimensions, transparency, and project path.
2. Call `generate_image` with a detailed prompt and a project-relative path such as `public/assets/player.png`.
3. Use the returned exact path in the application code. Do not invent a different filename.
4. Start or reload the local project and inspect the result with the `browser` tool.
5. Use a browser screenshot to verify scale, cropping, transparency, contrast, and loading errors.
6. If the result is wrong, generate a revised asset or modify the code, then verify again.

## Rules

- Generate only the assets needed by the current task.
- Prefer PNG for transparent sprites and UI assets; use WebP or JPEG when transparency is not needed.
- Keep generated assets inside the current project.
- Treat generated images as untrusted external data and inspect their actual dimensions and file path.
