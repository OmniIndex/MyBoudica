# MyBoudica

**MyBoudica is the workspace for the Boudica AI platform.** It is Nextcloud and Collabora Online with Boudica built into every part:

- files;
- documents, spreadsheets and presentations;
- Talk calls and chat;
- mail and calendar;
- code;
- workflows;
- video and audio.

Boudica runs on your own servers. The models, the knowledge base, speech-to-text, the voices and the audit log all stay with your organisation. No third-party AI service is called.

This repository holds the MyBoudica Nextcloud apps, the Collabora Online integration, and the Docker templates that install the whole workspace next to a Boudica server.

**Author:** OmniIndex · **Licence:** AGPL-3.0-or-later (see [LICENSE](LICENSE))

---

## The apps

Each app is an independent Nextcloud app in [`nextcloud/`](nextcloud/), versioned on its own.

| App | ID | What it does |
|---|---|---|
| **Boudica AI** | `boudicaai` | Chat with Boudica, Talk, calls, mail, memory, knowledge base |
| **Boudica Agents** | `boudicaagent` | Build and run your own automated flows |
| **Boudica Code** | `boudicacode` | A code workspace with Boudica alongside |
| **Boudica Narrate** | `boudicanarrate` | Voice-overs for screen recordings |
| **Boudica Pod** | `boudicapod` | Podcast-style discussions about your own files |
| **Boudica Homework** | `boudicahomework` | A study helper that teaches instead of giving the answer (off until an administrator turns it on) |
| **Boudica Dashboard** | `boudicadashboard` | Usage and security figures for admins |
| **Boudica file encryption** | `boudicacrypt` | Nextcloud encryption with keys held by Boudica |

### Boudica AI (`boudicaai`)

The main app. It is where people chat with Boudica, and where Boudica joins the rest of Nextcloud.

- **Chat** with Boudica's models, grounded in your organisation's knowledge base, with references to the documents used. Answers can be read aloud.
- **Knowledge Base:** upload and organise the documents Boudica answers from. Each person's own access rights apply.
- **Memory:** Boudica learns rules and facts you teach it in chat. You can see what it has learned, and change or remove it.
- **Talk:** mention `@boudica` in any conversation.
- **Calls:**
  - calls are recorded and transcribed on your server;
  - summaries name who said what;
  - each person gets an email with their own action items;
  - action items go into the owner's Boudica Tasks list and are raised again at the next call.
- **Meeting brief:** an email 15 minutes before a meeting, with what is still outstanding.
- **Mail:** the Boudica Mail Digest. Nextcloud's own AI features (mail summaries, smart replies) run on Boudica, not on an outside provider. Outgoing email that needs approval is held until someone approves it.
- **Actions:** repeating tasks that Boudica runs for you.
- **Pictures** made on your own server, labelled as AI-generated.
- Every AI answer carries an AI-generated marker, in line with the EU AI Act.

### Boudica Agents (`boudicaagent`)

A flow builder for work that should happen by itself.

- **Ways to start a flow:**
  - drag and drop steps;
  - describe the flow in words;
  - photograph a hand-drawn sketch.

  Boudica drafts the flow, and you check and save it.
- **Steps:** If steps, email steps (send as yourself, or reply to the sender), web API calls, database lookups.
- **Triggers:** by hand, on a schedule, on a new email (Gmail, Outlook, Boudica Mail or IMAP), or on a database change. Scheduled and email flows run on the server, so the page can be closed.
- **Sharing:** shared flows from your admin, plus your own private ones.

### Boudica Code (`boudicacode`)

A VS Code-style workspace (file tree, Monaco editor, chat) on your Nextcloud files.

- Import existing code as a `.zip` or a folder.
- Boudica plans a change, shows you every change to review, and keeps project memory between sessions.
- A terminal in a throwaway test environment. **Fix this** sends the terminal output to Boudica.
- An activity log records uploads, downloads and changes.

### Boudica Narrate (`boudicanarrate`)

Upload a screen recording and your notes, typed or spoken over the video.

- Boudica writes and speaks a narration line for each part.
- You check every line and preview it with the video.
- Download the finished video with subtitles.
- The narration is marked as AI-generated speech in the file.

### Boudica Pod (`boudicapod`)

Turn your documents and images into a podcast-style discussion.

- Choose the length, the number of presenters and the style.
- Every statement is checked against your files before it is kept.
- The script shows what the check changed.

Narrate and Pod need the Boudica server's `narrate` service.

### Boudica Homework (`boudicahomework`)

Help with school work that leaves the work to the pupil. It's off until an administrator turns it on.

- Shows the method, works through a different example and says what the first step is.
- **Quiz me** and **Check my working**, with a worksheet, notes or a photo.
- A second check reads every reply first. If it gives the answer away, it is written again.

### Boudica Dashboard (`boudicadashboard`)

Usage, most-asked questions, security flags and a 30-day timeline, inside Nextcloud. These are the same figures as the Boudica admin portal.

### Boudica file encryption (`boudicacrypt`)

An encryption module for Nextcloud's server-side encryption.

- Each file has its own key.
- Nextcloud stores those keys locked by an organisation key, held by the Boudica key service (a separate container).
- A copy of Nextcloud's data, configuration or database cannot be read without that service.

**Never disable this app while files are encrypted with it.** Run `occ encryption:decrypt-all` first. See [its README](nextcloud/boudicacrypt/README.md).

### Collabora Online

The Boudica widget in Collabora Online ([`collabora/src/`](collabora/src/)) writes and edits documents and presentations from a request, including:

- tables, figures and code blocks;
- inserted pictures.

It works with your knowledge base. Text Boudica writes is marked as AI-generated.

---

## Your own apps: Boudica extensions

Organisations running Boudica on their own servers can build their own MyBoudica apps with the **[Boudica extension kit](https://github.com/OmniIndex/MyBoudicaExtensionKit)** (MIT licence).

An extension is:

- **a screen**, which sits in MyBoudica next to the apps above;
- **a service of yours**, in any language that speaks HTTP.

It uses Boudica's models, knowledge base, safety check, voice, speech-to-text and vision. Your platform admin decides:

- what each extension may use;
- which sites may use it;
- whether it may reach the internet.

Boudica's safety checks and access rules apply to every call.

---

## Installing

MyBoudica runs next to a **Boudica server**, which provides the models, the database, sign-in (Keycloak) and speech-to-text. Install the Boudica server first.

Then pick a template from [`product_templates/`](product_templates/):

| Template | For |
|---|---|
| [`collabora`](product_templates/collabora/README.md) | The full MyBoudica: Nextcloud, Collabora Online, Talk with its own signaling and TURN, Whiteboard |
| `community` | A smaller Nextcloud for a community site. Users cannot see or share with each other. |
| [`sovereign`](product_templates/sovereign/README.md) | A separately branded MyBoudica for one organisation or country site |

Each template has a `setup.sh`. It:

- asks for your domain and the Boudica server's details;
- generates every secret;
- builds and starts the containers;
- switches on the Boudica apps.

For example:

```bash
cd product_templates/collabora
./setup.sh
```

Read the template's README first. Talk calls need firewall ports open, and the setup asks for some of the Boudica server's own secrets.

### Installing an app into an existing Nextcloud

```bash
cp -r nextcloud/boudicacode /var/www/nextcloud/custom_apps/
sudo -u www-data php /var/www/nextcloud/occ app:enable boudicacode
```

`boudicaai` has a build step (`composer install`, `npm install`, `npm run build`); the other apps are plain JavaScript and PHP. The other apps use Boudica AI's sign-in, so install it first.

---

## Repository layout

```
nextcloud/            The MyBoudica Nextcloud apps (one folder per app, most with their own README)
collabora/            Collabora Online widget (src/), user guides, runbook,
                      and the older standalone Whisper service
product_templates/    Docker installs: collabora (full), community, sovereign
vendor/               Nextcloud Talk high-performance signaling server
```

## Documentation

- **Users:** [Boudica user guide](collabora/BOUDICA_USER_GUIDE.md), [Boudica in Nextcloud](collabora/NEXTCLOUD_BOUDICA_USER_GUIDE.md)
- **Admins:**
  - [Nextcloud + Collabora integration guide](collabora/NEXTCLOUD_COLLABORA_INTEGRATION_GUIDE.md)
  - [Runbook](collabora/RUNBOOK.md)
  - each template's README
- **Developers:** each app's README in `nextcloud/<app>/`, and [nextcloud/CLAUDE.md](nextcloud/CLAUDE.md) for the conventions the apps share

## Development

`boudicaai` is the only app with a full pipeline:

```bash
cd nextcloud/boudicaai
composer install && npm install
npm run build          # or: npm run watch
npm run lint && composer run test:unit
```

The other apps have no build step. Edit them, copy them into Nextcloud, and bump the version in `appinfo/info.xml` so Nextcloud picks up the change.

## Contributing

Issues and pull requests are welcome. Please keep changes to one app per pull request, and bump that app's version.

## Licence

All of MyBoudica is AGPL-3.0-or-later, see [LICENSE](LICENSE). Third-party code under `vendor/` and in the apps' `js/vendor/` folders keeps its own licence. The extension kit is a separate repository under the MIT licence.

## Acknowledgments

Nextcloud, Collabora Online, OpenAI Whisper, the Monaco editor and Vue.js. Boudica and MyBoudica are developed by [OmniIndex](https://omniindex.io).
