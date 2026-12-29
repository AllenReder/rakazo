# What `personal` adds to upstream

One row for each feature or fix that `personal` has and its upstream release (v0.47.0) lacks. Rows leave the list when a merged release contains them. Whether a pull request is still open is left to GitHub.

## Open upstream pull requests

“Contains” is the pull request commit whose content `personal` has. Commits after it are still to be brought in. A **merge** keeps upstream ancestry; a **pick** is a copy, so `git merge-base` cannot see it and this table is the only record.

| Pull request                                           | Adds                                                        | Contains     | How                                            | Migrations                                                                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------- | ------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [#10918](https://github.com/elie222/rakazo/pull/10918) | Show a bot reply as several chat bubbles                    | `d9cdac1998` | merge at `0a7e0283f0`, then pick: `011510b82d` |                                                                                                            |
| [#10975](https://github.com/elie222/rakazo/pull/10975) | Upload attachments while the bot keeps working              | `ed52442d26` | merge                                          | `20270319000000_attachment_uploads`, `20270319000001_protect_attachment_reservations`                      |
| [#10977](https://github.com/elie222/rakazo/pull/10977) | Point and Ask in shared bot chats for solo Spaces           | `e4d603c988` | merge                                          | `20270319000000_shared_point_ask`, `20270320000000_point_ask_guards`, `20270321000000_point_ask_lifecycle` |
| [#11006](https://github.com/elie222/rakazo/pull/11006) | Choose a routine's model and thinking level                 | `8272b17a8f` | merge                                          | `20270320000005_manual_routine_model_snapshot`                                                             |
| [#11031](https://github.com/elie222/rakazo/pull/11031) | Send routine results to selected group chats                | `8cef6a5662` | merge                                          | `20270321000000_routine_result_delivery`                                                                   |
| [#11166](https://github.com/elie222/rakazo/pull/11166) | Open the menu bar chat at the latest message                | `0688f01e5a` | pick: `e45c4d1763`, `62df82d2d3`               |                                                                                                            |
| [#11167](https://github.com/elie222/rakazo/pull/11167) | Attach files and pictures in the menu bar chat              | `88a82ebbea` | pick: `0a9048ff72`                             |                                                                                                            |
| [#11182](https://github.com/elie222/rakazo/pull/11182) | Formatted replies and CJK link endings in the menu bar chat | `b7f8311fe1` | pick: `eecad4fcc0`, `cf278ad899`               |                                                                                                            |

## Upstream commits ahead of a release

Already on upstream `main`. When a release contains one, take upstream's version.

| Pull request                                           | Adds                                                   | How                   |
| ------------------------------------------------------ | ------------------------------------------------------ | --------------------- |
| [#10921](https://github.com/elie222/rakazo/pull/10921) | Read and reply to bot messages from the macOS menu bar | merge at `e31059f1ea` |
| [#11126](https://github.com/elie222/rakazo/pull/11126) | Keep the menu bar chat idle when hidden                | pick: `d74491a8d9`    |
| [#11116](https://github.com/elie222/rakazo/pull/11116) | Stricter file write approval and group tool limits     | pick: `5b69a93e3c`    |
| [#11130](https://github.com/elie222/rakazo/pull/11130) | Run only the local tools offered to the run            | pick: `6ce592349a`    |
| [#11193](https://github.com/elie222/rakazo/pull/11193) | Validate local tool arguments                          | pick: `42158fb43d`    |
| [#11197](https://github.com/elie222/rakazo/pull/11197) | Parse shell commands as a syntax tree                  | pick: `5963bdc347`    |
| [#11237](https://github.com/elie222/rakazo/pull/11237) | End bare chat links at CJK punctuation                 | pick: `eaf6a24391`    |
| [#11158](https://github.com/elie222/rakazo/pull/11158) | Test corrections for #11130                            | pick: `3b8099ccaf`    |

## Only on `personal`

Kept through every upstream merge. “Check” is what an upstream change can break without a conflict.

| Feature                                                 | Where                                                                                                                          | Check                                                                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native Telegram client and Mini App                     | [Guide](zh-CN/telegram-client.md); `995b9a2adb` to `bceb6fc3aa`                                                                | Migrations `20270322000000_personal_telegram_clients`, `20270322001000_telegram_mini_app_sessions`, `20270322002000_telegram_update_time`, `20270322003000_telegram_split_replies` |
| ChatGPT plan sign-in                                    | [Fork PR #1](https://github.com/AllenReder/rakazo/pull/1), `13d64ec3e5`; `packages/adapters/src/providers/model/chatgpt-plan/` | The patch to Pi's OAuth entry point still applies to upstream's Pi version                                                                                                         |
| Split replies in the menu bar chat                      | `b8d49ffbb8`                                                                                                                   | Joins #10918 and #10921; offer it upstream once both are merged                                                                                                                    |
| `linux/amd64` server images only                        | `bd77089e8e`; `publish-server-image.yml`                                                                                       | Other branches and version tags still build both platforms                                                                                                                         |
| Pull request checks in the fork                         | `ci.yml`, `security.yml`, `.github/scripts/personal-native.sh`                                                                 | Pull requests into `personal` run Tests on GitHub's runners, and native jobs only for native changes                                                                               |
| Mac app without an update feed                          | `apps/desktop/electron-builder.personal.cjs`                                                                                   | The app has no `app-update.yml`                                                                                                                                                    |
| Web client built after the server bundles               | `ec2beda4b7`; `infra/compose/Dockerfile`                                                                                       | Keeps peak build memory low                                                                                                                                                        |
| Branch rules, this list and the `personal-update` skill | `AGENTS.md`, `.agents/skills/personal-update/`                                                                                 |                                                                                                                                                                                    |
