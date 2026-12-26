# Nova AI — Project Rules (`AGENTS.md`)

- **Brand & Scope:** **Nova AI** is a 100% pure standalone Gemini AI web assistant (text chat, deep reasoning, Psikotes tutor, image/PDF vision, Gemini Live voice + camera/screen share) with **zero database / zero Google Sheets / zero Zandila UI or backend**.
- **Environment:** Requires only `GEMINI_API_KEY` on Vercel (Root Directory: `web`).
- **UI Aesthetic:** Dribbble Iridescent Lavender-Pearl (light) & Luminous Obsidian Mesh (dark) with a floating, borderless 3D audio-reactive voice orb (`#voiceOverlay`) and clean glass composer (`Tanya apa saja`).
- **Performance & Context Hygiene:** Avoid heavy `backdrop-filter: blur(...)` on large/repeating containers. Keep `systemInstruction` static for Gemini KV prefix caching, pass compact `recentHistory` (`<= 6` turns) in the user prompt, and scale `thinking` effort (`low` / `medium` / `high`) by task complexity.
- **Deploy & Backup:** Verify JS/HTML syntax before pushing. Commit & push to GitHub (`origin` -> `https://github.com/miranacozywear-ai/NovaAi.git`, branch `main`) — Vercel (`novaai-web-omega.vercel.app`) auto-deploys from `main`.
