# Changelog

herdr web ui is versioned with [semantic versioning](https://semver.org/). Each release is a
`vX.Y.Z` Git tag with a GitHub release. Installs update only to releases; commits on `main`
between releases do not reach them. Remote-PC runtime bundles are versioned separately as
`remote-vN` releases.

## [Unreleased]

## [0.5.15] - 2026-12-04

### Added
- The sidebar's PCs can be put in another order on this device: drag a PC's header onto another PC,
  or press Alt+↑/↓ on its name. The header's PC switch and the command palette follow the same order.
  ([#5175](https://github.com/devswha/ovis/pull/5175) by @nberenbold)
- On Linux, choose a named answer to a live Copilot single-choice question from Chat.
  Answer **Other** in Terminal.
  ([#4933](https://github.com/devswha/ovis/pull/4933) by @YuuuXie)
- Agents can browse in your own browser: Chrome, Edge, Brave, ego lite, Vivaldi or Chromium, signed in as you. Pick it
  under Settings → Browser → Browser agents use and allow it once from `chrome://inspect/#remote-debugging`. Each agent
  works in a window of its own and never sees your tabs, your blocked sites stay blocked, and the right panel's card
  brings an agent's window to the front. The built-in browser stays off unless you turn it on.
  ([#5236](https://github.com/devswha/ovis/pull/5236))
- Attach an ACP v1 agent by adding a driver spec. Its permission requests still go to a person.
  ([#5232](https://github.com/devswha/ovis/pull/5232))
- When this PC's firewall keeps phones off the direct connection's port, **Direct connection** in
  Settings says so, with the one command that opens it for this PC's system (firewalld, ufw, macOS
  or Windows) and **Copy**.
  ([#5235](https://github.com/devswha/ovis/pull/5235))
- FAP callers see a child's pending questions as `requests` in `thread_read` and answer them
  with `request_answer`. Permission requests still go to a person.
  ([#5232](https://github.com/devswha/ovis/pull/5232))
- An agent can list its own closed children's sessions with FAP `sessions` and go on in one with
  `thread_create({ session })`, for Claude Code, Codex, OmO and omp.
  ([#5232](https://github.com/devswha/ovis/pull/5232))
- Hide the separate Agents list when agents are shown under workspaces, giving the PCs list more room.
  ([#5237](https://github.com/devswha/ovis/pull/5237) by @sskys18)
- Ovis installed with `install.sh` on Linux or macOS now updates from Settings → **About** →
  **Update and restart**, as other installs do: it downloads the new release's signed binary and
  switches to it once it answers, instead of asking you to run the installer again. Windows still
  updates by running the installer again.
  ([#5231](https://github.com/devswha/ovis/pull/5231))
- Settings → Appearance → **List switch atop the sidebar** (off by default) adds a switch at the top of
  the sidebar that shows **All** lists as before, only **Workspaces**, or only **Agents**, each alone at
  full height, remembered per device. Agents alone lists them by state (Needs you, Working, Done, Idle),
  or in your named groups when you have some. The **+** at the end of the switch opens New tab with
  agent… for the workspace you have open.
  ([#5184](https://github.com/devswha/ovis/pull/5184) by @bjonathan)

### Changed
- The message box shows a pasted, picked or dropped image as `[Image #N]` where it went in, instead of
  the uploaded file's path, as Claude Code's prompt does. The agent still receives the path, and a
  saved draft keeps it across a reload. Editing a label so it no longer reads `[Image #N]` takes its
  image out of the message, and Remove on the image takes its label out of the text.
  ([#5216](https://github.com/devswha/ovis/pull/5216) by @ricardofelixb)
- A sent chat message shows each image it names as the same `[Image #N]` label where it was put,
  instead of the uploaded file's path. The label opens the image, its thumbnail above the message
  carries the same number, and the row shown right after sending draws them the same way. A message
  that is only an image shows its thumbnail without an empty bubble.
  ([#5216](https://github.com/devswha/ovis/pull/5216) by @ricardofelixb)
- An alert names the window its pane is in, when herdr has a name for it: the in-app card, the system
  notification and the push say `distark_config · ovis` rather than the project alone, so the
  sessions of one project send alerts telling them apart.
  ([#5208](https://github.com/devswha/ovis/pull/5208) by @jtoy)
- The Browser panel shows one card per agent: a picture of the page it works on (press it to watch
  it large and take control) and one line of what it is doing now, such as
  `Clicking “First post” on News`, with its earlier steps folded behind that line. It works the same
  for the desktop app's built-in browser and a PC's own browser. The line names the field an agent
  types in, not what it types, and leaves out the query of an address.
  ([#5228](https://github.com/devswha/ovis/pull/5228))
- On herdr-core, reading a working agent's screen for a waiting card no longer reads the whole core
  each time: with 30 working agents the server sends herdr-core about half as many requests a second.
  ([#5230](https://github.com/devswha/ovis/pull/5230))
- In the phone apps and app.ovis.sh, Add PC is the sidebar's last row and in the header's PC menu, and
  opens Add PC itself with Back to the PC: there is no list of PCs to pick from on the way.
  ([#5234](https://github.com/devswha/ovis/pull/5234))

### Fixed
- With the PC's browser for agents turned off (Settings → Browser), the app no longer asks that PC for
  its agents' tabs every few seconds: it asks nothing until the browser is turned on, and stops again
  once it is turned off.
  ([#5263](https://github.com/devswha/ovis/pull/5263))
- An image just sent from this page shows in its message at once, instead of a loading placeholder
  for a moment while it was fetched again from the PC.
  ([#5216](https://github.com/devswha/ovis/pull/5216) by @ricardofelixb)
- Antigravity background tasks leave the active count when Ovis reads their completion notices.
  ([#5259](https://github.com/devswha/ovis/pull/5259) by @ITCJ)
- A message sent to Agy with a terminal prompt's icons pasted in (Nerd Font private-use characters,
  which Agy leaves out of what it records) no longer stays under the chat as still waiting.
  ([#5240](https://github.com/devswha/ovis/pull/5240) by @Yoonwoo-Ha)
- Android Nightly updates can install over the previous signed Nightly without losing paired PCs or settings. Switch from a debug-signed Nightly once by uninstalling it first.
  ([#5239](https://github.com/devswha/ovis/pull/5239))
- Copying or quoting rendered KaTeX formulas from chat now outputs clean LaTeX instead of
  duplicated, broken MathML and visual glyphs.
  ([#5257](https://github.com/devswha/ovis/pull/5257) by @ITCJ)
- In the desktop app, an account PC whose first open failed no longer stays a plain link row with
  no workspaces under it until the window is left and shown again: it is checked and opened again by
  itself after 10 seconds, then less often. This was most visible right after signing in, when each
  PC holds the new sign-in for ten seconds.
  ([#5244](https://github.com/devswha/ovis/pull/5244))
- A GJC pane no longer reads INPUT for good after a question it asked was interrupted without an
  answer: the next prompt clears it, so the row shows the agent working again.
  ([#5238](https://github.com/devswha/ovis/pull/5238) by @sskys18)
- A new version that starts but then keeps stopping within its first ten minutes is replaced by the
  version that ran before it, and Settings says so, instead of Ovis restarting it until it gives up
  and stays down.
  ([#5231](https://github.com/devswha/ovis/pull/5231))
- The masked password field no longer stays up after the program has moved past its prompt when the
  terminal was resized at the same moment (a phone turned, its keyboard closed).
  ([#5233](https://github.com/devswha/ovis/pull/5233))
- The phone apps' sidebar lists every PC of the account: a PC opened through the account rather than a
  pairing is a tree of its own too, no PC shows twice, and the PCs that are off sit in one "N PCs off"
  fold instead of looking on.
  ([#5234](https://github.com/devswha/ovis/pull/5234))
- The PC whose pane is shown in the phone apps unfolds to show its workspaces, and the top bar names
  the PC the pane is on after moving between PCs, never an internal ID.
  ([#5234](https://github.com/devswha/ovis/pull/5234))
- Polling a PC whose built-in server browser is turned off no longer leaves unread 404 fetch
  responses open in the renderer; error bodies are now drained or cancelled and polling backs off
  to once a minute on `no_server_browser` (turning the browser on in Settings reads its tabs at
  once), preventing Linux Electron renderers from exhausting
  their file descriptor limit and turning black after ~30 minutes.
  ([#5256](https://github.com/devswha/ovis/pull/5256) by @almaz-uno)

## [0.5.14] - 2026-12-02

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.14

## [0.5.13] - 2026-11-28

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.13

## [0.5.12] - 2026-11-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.12

## [0.5.11] - 2026-11-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.11

## [0.5.10] - 2026-11-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.10

## [0.5.9] - 2026-11-21

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.9

## [0.5.8] - 2026-11-21

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.8

## [0.5.7] - 2026-11-21

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.7

## [0.5.6] - 2026-11-20

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.6

## [0.5.5] - 2026-11-19

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.5

## [0.5.4] - 2026-11-15

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.4

## [0.5.3] - 2026-11-12

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.3

## [0.5.2] - 2026-11-10

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.2

## [0.5.1] - 2026-11-08

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.1

## [0.5.0] - 2026-11-07

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.5.0

## [0.4.22] - 2026-10-31

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.22

## [0.4.21] - 2026-10-30

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.21

## [0.4.20] - 2026-10-29

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.20

## [0.4.19] - 2026-10-28

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.19

## [0.4.18] - 2026-10-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.18

## [0.4.17] - 2026-10-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.17

## [0.4.16] - 2026-10-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.16

## [0.4.15] - 2026-10-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.15

## [0.4.14] - 2026-10-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.14

## [0.4.13] - 2026-10-22

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.13

## [0.4.12] - 2026-10-18

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.12

## [0.4.11] - 2026-10-16

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.11

## [0.4.10] - 2026-10-16

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.10

## [0.4.9] - 2026-10-16

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.9

## [0.4.8] - 2026-10-12

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.8

## [0.4.7] - 2026-10-12

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.7

## [0.4.6] - 2026-10-11

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.6

## [0.4.5] - 2026-10-09

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.5

## [0.4.4] - 2026-10-09

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.4

## [0.4.3] - 2026-10-09

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.3

## [0.4.2] - 2026-10-09

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.2

## [0.4.1] - 2026-10-08

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.1

## [0.4.0] - 2026-10-08

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.4.0

## [0.3.52] - 2026-10-06

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.52

## [0.3.51] - 2026-10-06

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.51

## [0.3.50] - 2026-10-06

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.50

## [0.3.49] - 2026-10-04

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.49

## [0.3.48] - 2026-10-04

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.48

## [0.3.47] - 2026-10-03

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.47

## [0.3.46] - 2026-10-03

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.46

## [0.3.45] - 2026-10-03

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.45

## [0.3.44] - 2026-10-03

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.44

## [0.3.43] - 2026-10-02

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.43

## [0.3.42] - 2026-10-02

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.42

## [0.3.41] - 2026-10-02

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.41

## [0.3.40] - 2026-10-01

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.40

## [0.3.39] - 2026-10-01

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.39

## [0.3.38] - 2026-10-01

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.38

## [0.3.37] - 2026-10-01

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.37

## [0.3.36] - 2026-10-01

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.36

## [0.3.35] - 2026-09-30

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.35

## [0.3.34] - 2026-09-30

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.34

## [0.3.33] - 2026-09-29

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.33

## [0.3.32] - 2026-09-29

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.32

## [0.3.31] - 2026-09-29

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.31

## [0.3.30] - 2026-09-29

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.30

## [0.3.29] - 2026-09-28

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.29

## [0.3.28] - 2026-09-28

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.28

## [0.3.27] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.27

## [0.3.26] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.26

## [0.3.25] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.25

## [0.3.24] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.24

## [0.3.23] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.23

## [0.3.22] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.22

## [0.3.21] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.21

## [0.3.20] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.20

## [0.3.19] - 2026-09-27

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.19

## [0.3.18] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.18

## [0.3.17] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.17

## [0.3.16] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.16

## [0.3.15] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.15

## [0.3.14] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.14

## [0.3.13] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.13

## [0.3.12] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.12

## [0.3.11] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.11

## [0.3.10] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.10

## [0.3.9] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.9

## [0.3.8] - 2026-09-26

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.8

## [0.3.7] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.7

## [0.3.6] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.6

## [0.3.5] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.5

## [0.3.4] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.4

## [0.3.3] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.3

## [0.3.2] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.2

## [0.3.1] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.1

## [0.3.0] - 2026-09-25

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.3.0

## [0.2.1] - 2026-09-23

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.2.1

## [0.2.0] - 2026-09-23

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.2.0

## [0.1.0] - 2026-09-22

- Full release notes: https://github.com/devswha/ovis/releases/tag/v0.1.0

[Unreleased]: https://github.com/devswha/ovis/compare/v0.5.15...HEAD
[0.5.15]: https://github.com/devswha/ovis/compare/v0.5.14...v0.5.15
