# Nova AI — Project Rules (`AGENTS.md`)

- **Brand:** Always use **Nova AI** in all user-facing UI text, titles, voice greetings, and browser tab icons (zero Zandila logos or brand text in UI).
- **Database & Backend Integrity:** Never modify or break `/api/zandila`, `ZANDILA_SPREADSHEET_ID`, `ZANDILA_WEB_TOKEN`, `web/config.js`, or Google Sheets tab mappings (`Database Stok Legging`, `Database Stok Benang & Karet`, `Feedback Zandila`).
- **UI Aesthetic:** Dribbble Iridescent Lavender-Pearl (light) & Luminous Obsidian Mesh (dark) with a floating, borderless 3D audio-reactive voice orb (`#voiceOverlay`) and clean glass composer (`Tanya apa saja`).
- **Responsive & Mobile-First:** Zero horizontal/vertical clipping on mobile (`100dvh`, `overflow: visible` on welcome/orb, solid non-transparent popovers, PNG-only export on mobile, full action bar on desktop).
- **Performance:** Avoid heavy `backdrop-filter: blur(...)` on large/repeating containers (`.sidebar`, `.response`) so desktop/laptop rendering stays 60fps.
- **Deploy & Backup:** Deploy web changes from `web/` using `vercel deploy --prod --yes` (`zandilaai.vercel.app`) after verifying HTML tag balance, and commit & push backup changes to GitHub (`origin` -> `https://github.com/miranacozywear-ai/NovaAi.git`, branch `main`).
