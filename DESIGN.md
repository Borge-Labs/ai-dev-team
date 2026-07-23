# Design

## Theme

Engineers use this during focused implementation work on a laptop or external monitor, often beside a terminal. The UI should be light, quiet, dense enough for repeated use, and tuned for scanning long-running agent work.

## Color

Use OKLCH colors. The default surface is a tinted neutral with restrained accents:

- Canvas: `oklch(0.965 0.007 165)`
- Surface: `oklch(0.991 0.004 165)`
- Surface muted: `oklch(0.936 0.011 170)`
- Text: `oklch(0.22 0.014 178)`
- Muted text: `oklch(0.47 0.018 178)`
- Border: `oklch(0.84 0.018 170)`
- Primary: `oklch(0.48 0.105 166)`
- Blue: `oklch(0.49 0.116 235)`
- Amber: `oklch(0.67 0.13 72)`
- Red: `oklch(0.56 0.16 28)`

## Typography

Use system UI for interface text and `ui-monospace` for logs, IDs, and code-like data. Keep interface headings compact. Body lines should stay below 75 characters where possible.

## Components

- App shell with a narrow session/model rail and a central chat workspace.
- Collapse to single-column flow on mobile.
- Use cards only for repeated sessions, chat messages, subagent events, and login/composer forms.
- Buttons use clear labels. Keep radii at 8px or lower.
- Logs use monospace blocks with stable height and no layout shift during streaming.

## Motion

Use short opacity and transform transitions only. Respect reduced motion.
