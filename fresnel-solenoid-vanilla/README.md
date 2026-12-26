# FRESNEL SOLENOID (G1585)

A five-level 2D platformer set in storm-battered lighthouse lens chambers.
Plain HTML5, CSS3 and vanilla JavaScript. No React, no Vite, no Node, no backend, no build step.

## Files

```
index.html        the page; loads style.css and script.js by relative path
style.css         all styles: fonts, buttons, menus, play screen, HUD, solenoid display
script.js         the whole game in one file, in labelled sections
assets/
  favicon.svg
  fonts/          five .woff2 font files used by style.css
README.md
```

`script.js` sections, in order: shared numbers, collision, player, physics, input, effects, platforms,
solenoid system, pin-lock system, magnetic pulse, wind, fog, hazards, objects, the five levels, scoring,
drawing, sound, game engine, saving, menu backdrop, icons, interface.

All graphics are drawn on the canvas in code and all sound is synthesised with the Web Audio API,
so there are no image or audio files to go missing.

## Run it locally

Double-click `index.html`. It also works from any static web server.

## Deploy to Vercel

1. Put these files in a GitHub repository, with `index.html` at the top level of the repository.
2. On vercel.com choose Add New, then Project, and import the repository.
3. Framework Preset: **Other**. Leave Build Command, Output Directory and Install Command empty.
   With no build command and no `public` folder, Vercel serves the repository root as it is.
4. Click Deploy.

From a terminal instead: run `npx vercel --prod` inside this folder and accept the defaults.
Do not add a `package.json` or a `public` folder: either one changes what Vercel builds or serves.

## Controls

| Action | Keyboard / mouse | Touch |
| --- | --- | --- |
| Move | A / D or Left / Right | arrow buttons |
| Jump | Space (also W or Up) | jump button |
| Run | hold Shift | run button (tap to switch on and off) |
| Pulse Node A | J, or click the node | A button |
| Pulse Node B | K, or click the node | B button |
| Pulse Node C (levels 2 and 5) | L, or click the node | C button |
| Interact with a pin-lock | E | hand button |
| Pause | Esc | pause button in the HUD |
| Restart level | R | Restart Level in the pause menu |

## The solenoid mechanic

- **Nodes.** Each chamber has two or three magnetic nodes. A pulse energises one node for a few seconds;
  one node is live at a time. There is a short cooldown between pulses.
- **Magnetic plates** carry a node's letter and are solid only while that node is live.
  **Sliding platforms** are pushed toward the node you pulse. A live plate also holds lightweight tokens against the wind.
- **Pin-locks.** Press E at a console. The lock shows a sequence such as A, B, A, B and a ring closes once per beat.
  Pulse the node shown as the ring reaches the bright band. A correct pulse retracts a pin. A wrong node, an early pulse
  or a missed beat resets the sequence. Later locks have several steps, run faster, and are wired in order.

## Levels

1. **The First Beacon (Easy)**: movement, jumping, two nodes, one slow pin-lock. No wind or fog.
2. **The Tidal Chamber (Normal)**: three nodes, a ferry platform moved by pulses, a rotating barrier, the rising tide, falling tokens, a breeze.
3. **The Fogbound Passage (Medium-Hard)**: narrow ledges over the sea, drifting fog that hides the plates, a two-step lens alignment lock, a light bridge.
4. **The Storm Circuit (Hard)**: strong gusts that change direction, rain and lightning, collapsing plates, a live circuit that jams Node B, two fast locks, a 140-second countdown.
5. **The Final Prism (Very Hard)**: everything combined, five locks wired in order, ending with a three-step final sequence. 200-second countdown.

Three health points per level. Lens arms and live circuits cost one. The sea, the tide and falls cost one and return
you to the last lantern checkpoint. Losing all three, or running out the countdown, fails the level.

## Scoring and saving

Score: objectives (200 each), pulse sequences (150 each), tokens (100 each), pace against par (up to 700),
health left (150 each), clean rhythm (400 with no resets), and 200 for losing no tokens. One to three stars per level.

LocalStorage keeps unlocked and completed levels, best scores and times, stars, tokens, achievements, sound settings
and the latest played level. Settings has Reset progress with a confirmation.
