<p align="center">
  <img src="https://raw.cdn.amit.is-a.dev/uploads/c44b5507-icon.svg" height="100" width="100">
</p>

<h1 align="center">WhatsApp Logger (Self-Hosted)</h1>

<b><p align="center">A privacy-focused, self-hosted WhatsApp archiving tool. It captures messages (including deleted ones) via a linked device connection and stores them in your own Firebase Firestore database.</p></b>

<p align="center"><b>If this logger saves you time, please give it a <a href="https://github.com/notamitgamer/WhatsApp-Logger-Self-Hosted-">star on GitHub</a> ⭐ It takes two seconds and means a lot!</b></p>

> [!TIP]
> Check <a href="https://docs.amit.is-a.dev/whatsapp-logger/">guide</a> for detailed installation process.

## Features

* **Saved Contact Names**: Chats and group messages use the names from your phone's address book.
* **Anti-Delete**: Logs messages instantly. Messages deleted for everyone stay in the log, marked as deleted.
* **Edit History**: Keeps the original message and every edit, in order.
* **Privacy First**: You host the backend and database. No third-party servers access your data.
* **Secure Access**: Frontend is protected by a password validated against your backend.
* **Media Placeholders**: Photos, videos, documents, voice notes, stickers and polls are logged as readable placeholders like `[--- Image ---]`.
* **Android app**: A native Material 3 app with offline sync, PIN/biometric lock and a deleted-messages filter. See the Releases page.
* **Quota friendly**: Memory cache + compressed snapshot keeps Firestore use to a few reads per restart.
* **Search & Filter**: Search by content or filter by date.
* **Export**: Export chat logs to `.txt` files.
* **Live Server Logs**: See backend logs in the app under `Settings` -> `System Diagnostics` -> `Live server logs`, or visit `https://your-app.onrender.com/logs` after login.
* **Offline Ready**: Uses IndexedDB caching so you can read your logs even without an internet connection.

> [!NOTE]
> **Upgrading from an older version?** Check the [CHANGELOG](CHANGELOG.md) first. Backends older than v4.5.8 can no longer connect to WhatsApp. v4.3.0 moves your Render URL to `js/config.js`.

---

## Is It Safe?

> [!WARNING]
> **Use at your own risk.** The risk is low in the author's experience, but it is not zero. This project is not affiliated with or endorsed by WhatsApp or Meta.

I have been using this logger on my own account for about 1½ years without a ban. That is one person's experience, not a guarantee.

### Why the risk is kept low

| | |
|---|---|
| **Read-only** | Does not send messages or read receipts. |
| **Linked device** | Uses the same linked-devices feature you scan a QR code for. |
| **No interaction** | Your contacts receive nothing from it. |
| **Self-hosted** | Logs go to your own Firebase database, through your own server. |

### Where the risk is

| | |
|---|---|
| **Unofficial client** | It uses [Baileys](https://github.com/WhiskeySockets/Baileys), which may go against WhatsApp's Terms of Service. Your account could be restricted or banned, even though the logger only reads. |
| **Detection can change** | WhatsApp does not publish how it detects unofficial clients, and its systems can change at any time. |
| **Your data** | Anyone who gets your password, server or Firebase key may be able to read your chats. Keep them private. |
| **Other people's messages** | Use it only with your own account and follow your local privacy laws. |

---

## Android App

The Android app is a viewer for your own backend. Download the signed APK from the [Releases page](https://github.com/notamitgamer/WhatsApp-Logger-Self-Hosted-/releases).

* The package name and signing key are registered with Google's Android Developer Console (limited distribution account). This is not a Play Store listing or an app review by Google, and only a limited number of devices can be authorized.
* The package name is now `io.github.notamitgamer.walogger`. It installs as a **separate app** from older builds, so uninstall the old one after setting up the new one.
* Android may ask you to allow installs from your browser, and Play Protect may scan the APK.
* Google's developer verification rules may block or add steps to the install on some devices. You can use Android's advanced flow for unverified apps, install through ADB, or build and register your own copy.

---

## Prerequisites

1.  A **GitHub** Account.
2.  A **Render** Account (Free tier works).
3.  A **Firebase** Account (Free Spark plan works).
4.  A **WhatsApp** account on your phone.
5.  An **UptimeRobot** Account (Free).

---

## Step 1: Firebase Setup (The Database)

1.  Go to the [Firebase Console](https://console.firebase.google.com/) and create a new project.
2.  **Create Database**:
    * Navigate to **Firestore Database** in the sidebar.
    * Click **Create Database**.
    * Select a location (e.g., `nam5` or `eur3`).
    * Start in **Production Mode**.
3.  **Set Security Rules**:
    * Go to the **Rules** tab in Firestore.
    * Replace the rules with the following. As of v4.2.1, the frontend never talks to Firestore directly. Only your Render backend does, via the Admin SDK, which bypasses these rules entirely regardless of what they say. So there's no reason to allow any direct client access:
        ```javascript
        rules_version = '2';
        service cloud.firestore {
          match /databases/{database}/documents {
            match /{document=**} {
              // Deny all direct client access. The Admin SDK (your Render backend)
              // bypasses these rules entirely, so this only blocks browsers/apps
              // that try to read or write Firestore directly with a client SDK.
              allow read, write: if false;
            }
          }
        }
        ```
4.  **Get Backend Credentials (Service Account)**:
    * Go to **Project Settings** (Gear icon) -> **Service accounts**.
    * Click **Generate new private key**.
    * This will download a `.json` file. **Keep this safe.** You will need its content for Render.

That's everything you need from Firebase. The frontend doesn't need any Firebase configuration at all.

---

## Step 2: Deploy Backend (The Listener)

1.  **Fork this Repository** to your own GitHub account.
2.  Log in to [Render](https://render.com/).
3.  Click **New +** -> **Web Service**.
4.  Connect your forked repository.
5.  **Runtime**: Select **Docker**.
6.  **Environment Variables** (Critical Step):
    Add the following variables under "Advanced":
    * `FIREBASE_SERVICE_ACCOUNT`: Paste the **entire content** of the JSON file you downloaded in Step 1.
    * `AUTH_USER`: Set a username (e.g., `admin`).
    * `AUTH_PASS`: Set a strong password. This creates the lock for your logger.
7.  Click **Create Web Service**.
8.  Wait for the deployment to finish. Render will give you a URL like `https://your-app.onrender.com`.

### Excluding specific chats from logging

If there are chats you don't want logged at all (a bot, a broadcast/status JID, a business account), edit `EXCLUDED_JIDS` in `src/config.js` on your fork before deploying:

```javascript
// --- CONFIGURATION ---
const PORT = process.env.PORT || 3000;
const AUTH_USER = process.env.AUTH_USER;
const AUTH_PASS = process.env.AUTH_PASS;
const MAX_LOGS = 500;
const MAX_CONNECTIONS_PER_TOKEN = 15;
const VERSION = '4.x.x';
const EXCLUDED_JIDS = new Set(['']);

module.exports = {
    PORT,
    AUTH_USER,
    AUTH_PASS,
    MAX_LOGS,
    MAX_CONNECTIONS_PER_TOKEN,
    VERSION,
    EXCLUDED_JIDS
};
```

`EXCLUDED_JIDS` is a set of full JIDs (the `...@s.whatsapp.net` / `...@g.us` / `...@lid` identifiers, not just a phone number) that are skipped entirely. They won't be cached, streamed, or included in exports. It ships empty by default. You can find a chat's exact JID from the live server logs (`Settings` -> `System Diagnostics`) the first time it logs a message, then add it here, e.g. `new Set(['910123456789@s.whatsapp.net', '123456789@lid'])`, and redeploy.

---

## Step 3: Connect WhatsApp

1.  Open your Render URL (`https://your-app.onrender.com`) in a browser.
2.  You will be prompted for a login. Use the `AUTH_USER` and `AUTH_PASS` you set in Render.
3.  You will see a **QR Code**.
4.  Open **WhatsApp** on your phone:
    * iOS: Settings -> Linked Devices
    * Android: Three dots -> Linked Devices
5.  Tap **Link a Device** and scan the QR code.
6.  The page switches to **Connected** on its own. Your backend is now listening!

**No camera?** Use the **Phone number** tab on the link page, enter your number with country code, and type the 8-character code in WhatsApp (Linked devices -> Link a device -> Link with phone number instead).

**Upgrading from an older version?** Link once more after updating, create the Firestore index if `/logs` shows "Catch-up skipped" with a link, and optionally click **Delete old whatsapp_auth data** on the status page.

---

## Step 4: Setup Frontend (The Viewer)

Pick the option that matches how you host the frontend.

### Option A: Fork + auto-deploy (most common)

1.  Open your **fork** on GitHub and go to **`js/config.js`**. Click the pencil icon (**Edit this file**). It's a tiny file with a big `EDIT THIS ONE LINE` banner, so it's hard to miss.
2.  Paste your Render URL between the quotes (e.g., `https://your-app.onrender.com` - **No trailing slash**).
3.  Click **Commit changes**. If your hosting provider is connected to your fork and auto-deploys, it redeploys on its own and there's nothing to upload. Leave the file as it is afterwards.

### Option B: Self-host manually

1.  Download this repository (green **Code** button -> **Download ZIP**) or clone it. The frontend is made of `index.html` plus the `css/` and `js/` folders. Keep them together.
2.  Open **`js/config.js`** in a text editor (Notepad, VS Code, etc.). It is a tiny file with a big `EDIT THIS ONE LINE` banner, so it's hard to miss.
3.  **Fill in the details**:
    * `RENDER_BACKEND_URL`: Your Render URL (e.g., `https://your-app.onrender.com` - **No trailing slash**).
4.  **Deploy the Frontend**: Take these files and deploy them with whichever hosting provider you use. How to deploy is up to your provider.
    * `index.html`
    * `css/` and `js/` folders
    * `sw.js` and `manifest.json` (for the installable PWA)

### The setting (both options)

**It should look like this before you edit it:**
```javascript
const RENDER_BACKEND_URL = ""; // <-- PUT YOUR RENDER URL HERE
```

That's the only setting needed. As of v4.2.1, the frontend authenticates against your Render backend (`/api/verify`) and gets a session token back, used for every chat/message request over Server-Sent Events. Firebase credentials only ever live on the backend, set in Step 2.

### Frontend file layout

```
index.html        page markup (sidebar, chat area, modals)
css/              themes, layout, modals (loaded in the order listed in index.html)
js/config.js      <-- the only file you need to edit
js/*.js           app code, split by feature (boot, lock screen, SSE sync, chat UI, calendar, ...)
```

> **Note:** the scripts are plain `<script>` files that share one global scope, so the load order in `index.html` matters. If you add a file, add it to the list at the bottom of `index.html` and to `ASSETS` in `sw.js`.

---

## Step 5: Usage

1.  Navigate to your hosted frontend URL.
2.  You will see a Login Screen.
3.  Enter the same `AUTH_USER` and `AUTH_PASS` you configured on Render.
4.  Once unlocked, your chats will load from Firebase.
    * **Sidebar**: Shows chat list sorted by newest activity.
    * **Search**: Filter contacts by name or phone number.
    * **Export**: Download chat history as a `.txt` file.

> [!TIP]
> Install the **web app (PWA)** after publishing the page for better security and a native feel, and turn on **PIN** or **Biometric** lock in `Settings`.

---

## Step 6: Keep it Alive (UptimeRobot)

Render's free tier spins down after inactivity. To keep your logger running 24/7:

1.  Create a free account on [UptimeRobot](https://uptimerobot.com/).
2.  Click **Add New Monitor**.
3.  **Monitor Type**: HTTP(s).
4.  **Friendly Name**: WhatsApp Logger.
5.  **URL (or IP)**: `https://your-app.onrender.com/ping` (Make sure to add `/ping` at the end).
6.  **Monitoring Interval**: 5 minutes.
7.  Click **Create Monitor**.

> [!TIP]
> Enjoying it? Please [star the repo](https://github.com/notamitgamer/WhatsApp-Logger-Self-Hosted-) ⭐ Stars are the only payment this project asks for, and they help other people find it.

---

## Troubleshooting

* **`Connection closed (Status: 405)` again and again**: WhatsApp rejected the client version. Update to v4.5.8 or newer. If the logs show `Live version lookup failed`, your server could not reach `web.whatsapp.com`.
* **Connected, but new messages do not appear**: Check the Logs page for `Offline queue`. After downtime it can take a while to finish.
* **Names missing**: Click **Sync contact names** on the status page.
* **"No chats found"**: Send a message to the linked WhatsApp account to trigger the first log.
* **"Incorrect Credentials"**: Ensure your Render backend is running and you are using the exact Username/Password defined in Render Environment Variables.
* **Proof/Phone Numbers**: If a chat shows a long ID (e.g., `1155...@lid`), wait a few minutes. The backend automatically syncs contacts and updates the record with the real phone number.

## Disclaimer

This tool is for personal archiving purposes. Using it to log conversations without consent may violate privacy laws in your jurisdiction. The author is not responsible for misuse. Thank you for using it responsibly.
