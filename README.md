<p align="center"><img src="assets/icon.svg" alt="" width="96" height="96"></p>

# Tdarr Review

Review and approve Tdarr transcodes before they replace the files in your media library.

Tdarr can tell you that a transcode finished and passed a health check. It cannot tell you whether the picture still looks right, the dialogue is still in sync or the right audio tracks survived. Tdarr Review puts a person between the transcode and the library: every result waits in a separate folder until someone has compared it with the original and approved it. The original then goes to quarantine for seven days before it is deleted.

Release version: **[2.6.1](https://github.com/Desadius/Tdarr-Review/releases/tag/v2.6.1)** · Linux amd64 image `ghcr.io/desadius/tdarr-review:2.6.1` · [Change history](CHANGELOG.md)

The interface is available in **English** and **Čeština** (Czech is the initial default). This is a community project, independent of Tdarr, Radarr, Sonarr and Plex.

## How it works

```mermaid
flowchart LR
  L[Film library] --> T[Tdarr flow: transcode and health check]
  T -->|result and receipt| R[Separate Review folder]
  R --> H[Guided human review]
  H -->|approve| X[Verified replacement]
  X --> L
  X --> Q[Original kept in quarantine for 7 days]
  H -->|reject| N[Keep the original, record the reason]
```

1. **Your Tdarr flow writes its result to a separate Review folder** and leaves the original untouched. A small receipt records which source it belongs to ([Tdarr integration](docs/TDARR-INTEGRATION.md)).
2. **Review prepares comparison samples** in the background: picture frames, audio excerpts and short A/V clips.
3. **You go through one guided review**: *Preparation → Picture → Audio → Synchronisation → Decision*. Every confirmation is a box you tick yourself, and loading or playing a preview never ticks one.
4. **Approving one film or a batch** replaces the original in a durable, journalled transaction after Review checks that neither file has changed since you reviewed it. The original stays in quarantine until seven days after the approval.

Nothing is ever approved automatically.

## Features

- **Dashboard, library, history, savings and settings pages.**
- **Guided review** with the comparison tools in each step: PNG frames at 1:1, waveforms and alignment, 12-second headphone A/B, and playable A/V clips with a movable wipe or side by side.
- **Saved progress.** Pause a review, defer it with a note and resume later; synchronisation checks at the start, middle and end of the film keep their selected tracks and times.
- **External player or TV review**, plus a separate HDR/Dolby Vision confirmation on a named suitable device.
- **Technical assessment** that separates verified, failed and unknown evidence. It is not a probability that a film is flawless.
- **Safe approval.** The server requires a completed review, an unchanged file snapshot and the current review revision for both single and batch approval.
- **Rejection reasons and savings statistics.**
- **Radarr replacement request (optional).** If a source is bad, ask Radarr for a better release, restricted to the same or higher quality. The original stays in quarantine.
- **Recovery (optional, inside the same container).** Off by default; `RECOVERY_MODE` is `off`, `verify` or `repair`. Recovery confirms known decoding errors in originals twice, excludes the exact bad release, tracks the replacement and shares its status with Review.
- **TV series (optional).** Off by default. *Discovery* is read-only, and *Strict review* covers exactly bound single-episode SDR Matroska results from the v2 TV flow template. See [Add TV paths](docs/ADD-TV-PATHS.md).

Browser previews use H.264 and mono AAC. Detail previews are limited to 1920 × 1080 and Compact previews to 960 × 540. Supported HDR is converted to SDR. To judge native quality, HDR or surround sound, use a suitable external device. Tdarr runs the health check; Review does not repeat a full decode during normal approval.

## Requirements

- A Linux host with Docker (amd64). The file replacement relies on Linux, including directory `fsync`. The project is developed and used on Unraid.
- Tdarr with the Rust engine and its existing API and database schema. Newer Tdarr releases and Tdarr installations with API authentication need their own compatibility check.
- A Tdarr flow that writes its result to a separate Review folder instead of replacing the original ([Tdarr integration](docs/TDARR-INTEGRATION.md)).
- Optional: Radarr for replacement requests and Recovery; Sonarr for TV.

The image bundles Node 24.15.0 and Jellyfin FFmpeg 7.1.4.

## Quick start

On a Linux server with Docker Compose, install the published image:

```bash
git clone https://github.com/Desadius/Tdarr-Review.git
cd Tdarr-Review
cp .env.example .env
# Edit .env, create its host directories and set write permissions first.
# Set REVIEW_IMAGE_TAG=2.6.1 for this release.
docker compose pull review
docker compose up -d --no-build review
```

Then:

1. **Read [the installation guide](docs/INSTALL-UNRAID.md) before you enable file replacement.** It covers mappings, permissions and the Unraid template.
2. **Bind to your LAN if needed.** By default Review listens only on localhost. For LAN access, set `REVIEW_BIND_IP` to the server's LAN address and `PUBLIC_ORIGIN` to the exact address you type in the browser.
3. **Log in with the access key.** On first start, Review writes it to `access-key` in the mapped data directory; read it privately and enter it on the login page.
4. **Check the settings page.** Confirm the paths, the Tdarr database and, optionally, Radarr ([configuration](docs/CONFIGURATION.md)).

To build the image yourself instead, run `docker compose build review` and then `docker compose up -d review`.

**Updating?** Read [Before updating](CHANGELOG.md#before-updating) in the changelog first. A two-container installation of 1.11.0, with a separate Recovery container, moves with [the 2.0 migration guide](docs/MIGRATE-TO-2.0.md).

## Documentation

**Install and run**

| Document | Contents |
| --- | --- |
| [Installation on Unraid](docs/INSTALL-UNRAID.md) | Docker image, mappings, permissions, login and first configuration |
| [Community Applications](docs/COMMUNITY-APPS.md) | Unraid template, maintainer submission and catalog status |
| [Configuration](docs/CONFIGURATION.md) | Paths, database, Radarr and Recovery settings |
| [Tdarr integration](docs/TDARR-INTEGRATION.md) | Flow placement, health checks and receipt format |
| [Movie flow nodes](docs/MOVIE-FLOW.md) | Review-critical movie flow nodes mirrored in this repository |
| [Operations](docs/OPERATIONS.md) | Updates, backup, restart and troubleshooting |
| [Migration to 2.0](docs/MIGRATE-TO-2.0.md) | Moving a two-container installation to one container |
| [Recovery registry migration](docs/MIGRATE-RECOVERY-REGISTRY.md) | Keeping private Recovery approvals during updates |

**Use**

| Document | Contents |
| --- | --- |
| [User guide](docs/USER-GUIDE.md) | Review, approval, rejection, Radarr requests, Recovery cases and TV |
| [Guided comparison](docs/GUIDED-COMPARISON.md) | The full-screen media-first review pass |
| [A/V comparison](docs/AV-COMPARISON.md) | Wipe and side-by-side clips, track selection and playback |
| [Prepared samples](docs/PREPARED-SAMPLES.md) | Background preparation, language preferences and bounded cache |
| [Interface languages](docs/UI-LANGUAGES.md) | English/Czech selection and preserved review progress |

**TV series**

| Document | Contents |
| --- | --- |
| [Add TV paths](docs/ADD-TV-PATHS.md) | Off, Discovery and Strict review modes and their setup |
| [TV flow template](docs/TV-FLOW.md) | The versioned Tdarr flow for TV episodes |
| [Sonarr inspector](docs/SONARR-INSPECTOR.md) | Manual, read-only inspection of one Sonarr series |
| [TV episode binding](docs/TV-EPISODE-BINDING.md) | How a file is bound to exactly one episode |

**Design and development**

| Document | Contents |
| --- | --- |
| [Architecture and safety](docs/ARCHITECTURE.md) | Replacement transaction, lifecycle and quarantine |
| [Review workflow](docs/REVIEW-WORKFLOW-DESIGN.md) | Checklist, observations, revisions and approval gates |
| [Decision records](docs/adr/) | Architecture decisions (ADRs) |
| [Glossary](GLOSSARY.md) | Project terms |
| [Development](docs/DEVELOPMENT.md) | Tests, fixtures and compatibility limits |
| [Verification](docs/VERIFICATION.md) | Recorded verification of each release |
| [Release process](docs/RELEASES.md) | Separate source publication, Docker publication and deployment |
| [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) | How to report issues and propose changes |
| [Český přehled](docs/README-CS.md) | Rychlý rozcestník v češtině |

## Development

There are no npm dependencies. Use Node 24.

```bash
npm run check       # syntax, version and source-text checks
npm test            # unit and regression suite (Review and Recovery)
npm run typecheck   # JSDoc type check with pinned dev-only TypeScript
npm run test:docker # the suite in an isolated node:24 container
```

Some tests need Linux (directory `fsync`, POSIX modes); on other systems they are skipped and listed at the end. Changes to the approval flow also need the integration test with synthetic media. Tests and scripts must never touch real media or a real Tdarr, Radarr or Sonarr instance. See [Development](docs/DEVELOPMENT.md) and [Contributing](CONTRIBUTING.md).

```text
review/       Web application (server, routes, UI) and its tests
recovery/     Optional Recovery worker and its tests
templates/    Unraid template and Tdarr flow templates
examples/     Configuration and Tdarr custom-function examples
fixtures/     Synthetic test data
tools/        Check, test, Docker smoke and demo scripts
docs/         Installation, user, architecture and development documentation
Dockerfile    Review image built on the Tdarr runtime
compose.yaml  One Review service; Recovery is selected with RECOVERY_MODE
```

## What stays private

Personal configuration, credentials, journals, film files and one-off repair approvals are not in the repository or the images. Publishing the source, publishing an image and updating a running installation are three separate steps ([release process](docs/RELEASES.md)). Moving the `latest` tag is a separate decision; for this release, use the explicit `2.6.1` tag.

## License

The project's own code, templates and documentation use the [MIT license](LICENSE). Upstream runtime components keep their own licenses; see [NOTICE](NOTICE).
