# Valu Dash Hub

A self-hosted home hub for Amazon Alexa devices, Fire TVs, lights (WLED, Govee, Hue…), thermostats, sequences and
cameras — with 24/7 recording, AI detection (people, vehicles, animals, packages) and a full web app that runs in any
browser. Free and open source under the **GNU AGPL-3.0**.

- **Hub + web app:** this repository (free).
- **Windows app:** this repository, `desktop/` + `build-win.ps1` (free). Download it from Releases.
- **Android / Fire TV / Fire tablet app:** this repository, `android/` (free). Download the newest APK:
  https://github.com/valusoft2026/valu-dash-hub/releases/latest/download/Valu-Dash-Android.apk ([how to install](android/README.md)).
- **iPhone, iPad and Mac apps:** on the App Store (paid) — native shells for this hub with notifications, a full-screen
  camera panel and the Mac menu bar. They are not part of this repository.

## Quick install

```bash
git clone https://github.com/valusoft2026/valu-dash-hub ~/valu-dash && cd ~/valu-dash
cp -n .env.example .env && mkdir -p data
sudo docker compose up -d --build
```

Then open `http://<server-ip>:47823`. Details below.

## How it fits together

- **The hub** runs in Docker on your server, like Home Assistant or Homebridge. It holds your account, the Amazon sign-in, devices, rooms, the floor plan and device photos.
- **Screens connect to it:** the Mac/PC app, any browser, tablets, a fridge screen, and later an Android app. They all show the same home and stay in sync live.
- **Each screen keeps its own look:** theme, button style, wallpapers, home photo, favorites, default view and wall-panel mode. Changing them on one screen never changes another.

## Install the hub (Docker)

Requirements: Docker with the compose plugin.

```bash
mkdir -p ~/valu-dash && cd ~/valu-dash      # or unzip the release here
cp -n .env.example .env                      # change VALU_PORT / VALU_LOGIN_PORT if they're taken
mkdir -p data                                # must exist before starting so it belongs to you
docker compose up -d --build
```

Then open `http://<server-ip>:47823` and follow the setup assistant:

1. **Create your account:** you'll use it to sign in from every screen.
2. **Sign in to Amazon:** Amazon's own sign-in page opens on port 47824. Your session is stored only in `./data`.
3. **Check your devices.**
4. **Rooms:** pick rooms (suggested from your Alexa groups and device names), then confirm which room each device goes in.
5. **Cameras (optional):** enter your go2rtc address. Ring cameras from Scrypted work through go2rtc.
6. **Remote access:** home network only, or Internet too.

### Ports

| Port | What | Change it with |
|---|---|---|
| 47823 | The panel and API | `VALU_PORT` in `.env` |
| 47824 | Amazon sign-in page (only used while signing in) | `VALU_LOGIN_PORT` in `.env` |
| 47825 tcp+udp | Live camera video (WebRTC) | `VALU_WEBRTC_PORT` in `.env` |
| 47830, 47831 | Internal video engine (local only) | `VALU_ENGINE_PORT`, `VALU_RTSP_PORT` |
| 47840+ | Apple Home, one per camera | `VALU_HOMEKIT_PORT` |

The container uses normal bridge networking, so it only takes the ports listed above. Check whether they're free with `ss -ltn | grep -E ':(47823|47824|47825)\b'`.

### Data and backups

Everything lives in `./data` next to `docker-compose.yml`: your account, the Amazon session, rooms, screens and photos. Back up that folder.

### Updating

**Settings → Backup & about → Updates** shows new releases (from this repo's GitHub Releases) and installs them with one
press. Or from the command line:

```bash
cd ~/valu-dash && git pull && sudo docker compose up -d --build
```

### Using a prebuilt image

Tagging a release (`v*`) runs `.github/workflows/docker.yml`, which publishes `ghcr.io/valusoft2026/valu-dash-hub` for amd64 and arm64. Anyone can then install it with just `docker-compose.yml` and `.env`, with `VALU_IMAGE=ghcr.io/valusoft2026/valu-dash-hub:latest` set in `.env` and `docker compose pull && docker compose up -d`.

## Cameras and 24/7 recording

- **Ring:** Cameras → Setup → sign in. If your Ring account uses 2-step verification, a code box appears; type the code Ring texts or emails you. The password isn't stored, only Ring's sign-in token.
- **Other cameras:** Eufy (turn on RTSP in the Eufy app), Wyze (RTSP firmware or Wyze Bridge), Reolink, Amcrest, Tapo/Kasa, Scrypted rebroadcast, or any RTSP/ONVIF camera. Paste the stream address in Cameras → Setup → Add a camera.
- **Recording drive:** Cameras → Setup → **Where recordings go**. Tap a drive (plug-in drives under `/media`, NAS shares under `/mnt`). Choose **The whole drive** or **Only part of it** (slider or 25/50/75 %). It tells you about how many days that holds. When the space fills up, the oldest footage is replaced automatically.
- **Folders:** `Valu Dash Recordings/<Camera>/<Year>/<Month>/<Day>/HH-MM-SS.ts`. Clip exports go in `<Camera>/Exports` and are never deleted.
- **24/7** is a checkbox per camera. Battery cameras can't stream nonstop, so they get **Save event clips** instead. If a battery camera is plugged in, tick **It's plugged in**.
- **Recordings:** a calendar shows days with footage, with dots for AI events. **All cameras** stacks every camera's day on one timeline. Zoom (24h / 6h / 1h / 15m), scroll, and tap to play. Set **In** and **Out**, then **Export clip** for an MP4. A camera's live view also has **Start clip** / **Stop & save clip**.
- **AI detection** (on the hub, nothing leaves your home): finds people, vehicles, animals and packages on cameras that record 24/7, and notes their color. Each event saves a picture. It checks one frame a second and only runs the model when something moves (about 75 ms a check on a normal CPU).
- **Search:** plain words, e.g. "red car last night", "people at the garage this week", "packages today", "dog Tuesday".
- **Reports:** today, yesterday, 7 or 30 days. Counts per camera, the busiest hours, and first and last activity. Built from the event log when you open it, so nothing extra runs in the background.
- **Watch** (neighborhood watch): every camera on one wall, a live list of everything seen, a last-hour tally, and **Alert me on everything** (or only after dark).

Files are 5-minute MPEG-TS pieces of the camera's own H.264 video. Nothing is re-encoded, so CPU stays low, and a power cut loses only a few seconds.

### Recording to a NAS (QNAP etc.)

1. On the QNAP: Control Panel → Network & File Services → NFS → enable NFSv4. Then make a shared folder (e.g. `recordings`). Under its NFS permissions, allow your server's IP with read/write and `no_root_squash` off.
2. On the server:
   `sudo apt install -y nfs-common && sudo mkdir -p /mnt/nas && echo 'QNAP-IP:/recordings /mnt/nas nfs4 defaults,_netdev,nofail 0 0' | sudo tee -a /etc/fstab && sudo mount -a && sudo chown $(id -u):$(id -g) /mnt/nas`
   Using Samba (SMB) instead: `sudo apt install -y cifs-utils && sudo mkdir -p /mnt/nas && printf 'username=valudash\npassword=YOURPASSWORD\n' | sudo tee /root/.qnap-cred >/dev/null && sudo chmod 600 /root/.qnap-cred && echo "//QNAP-IP/recordings /mnt/nas cifs credentials=/root/.qnap-cred,uid=$(id -u),gid=$(id -g),vers=3.0,_netdev,nofail 0 0" | sudo tee -a /etc/fstab && sudo mount -a`
3. In Valu Dash, choose `/mnt/nas` and set **Use at most (GB)**, e.g. 6000 for 6 TB of an 8 TB NAS.

### Removing Scrypted (once Valu Dash is recording your Ring cameras)

Ring allows one sign-in to refresh its token at a time, so don't run both against Ring for long. When you're happy with Valu Dash:
`docker stop scrypted && docker rm scrypted`
(Check the name first with `docker ps --format '{{.Names}}'`. If you installed it with its own compose file, run `docker compose down` in that folder instead.) Its data folder stays until you delete it yourself.

### Apple Home (HomeKit) cameras

Cameras → Setup → **Apple Home**. Switch a camera on and it shows a HomeKit code and QR code. On your iPhone, open the Home app → **+** → **Add Accessory**, and scan it. Every camera is its own accessory with its own code, on port 47840, 47841, and so on. Apple Home gets live video and snapshots. Ring doorbells ring in Apple Home, and Ring motion and people Valu Dash spots appear as motion. This needs `network_mode: host`, which the included docker-compose.yml already sets.

Google Home only accepts cameras through a cloud account link, so it can't work from your own server. Alexa already sees Ring cameras through the Ring skill.

## People and permissions

Settings → People & security. Roles: **Owner** (everything), **Admin** (everything except changing the owner), **Member** (everything except Settings), **Resident** (control, broadcast and live cameras), **Viewer** (live cameras only), **Guest** (only the devices you pick, until a date). Anyone can be renamed, the owner included. You can switch individual permissions on or off for anyone: deleting recordings, adding devices, signing in from outside the home, and so on.

## On your phone

iPhone/iPad: open the hub's address in **Safari** → **Share** → **Add to Home Screen**. Android: Chrome → ⋮ → **Install app**. Away from home this needs Remote access (below). Settings → Remote access has a step-by-step guide.

## Several homes

Each property runs its own hub, which keeps its cameras and recordings on its own drive. Add the other hub under Settings → Homes, then switch homes from the home name at the top of the sidebar.

## Security

- Everyone signs in. Passwords are hashed with scrypt, and 5 wrong tries lock that address out for 15 minutes.
- Sessions use HttpOnly cookies. Changes must come from the hub's own page, so other websites can't send commands to it.
- The hub answers your home network only, until you switch on Remote access. Accounts without **Sign in from outside** stay home-only even then.
- The container runs as your user (not root) with `no-new-privileges`.
- **Never** forward 47823–47825 on your router. Use a Cloudflare Tunnel, Tailscale, or a reverse proxy with a certificate.
- Settings has a **Download backup** button. The backup contains your Amazon and Ring sign-ins, so keep it private.

## Remote access

By default the hub only answers your home network. Tailscale counts as home, so if you use Tailscale it already works away from home with no changes.

To use it over the Internet the way many Home Assistant users do, without opening router ports:

1. In Cloudflare Zero Trust → Networks → Tunnels, create a tunnel. Add a public hostname (e.g. `home.yourdomain.com`) whose service is `http://localhost:47823`.
2. Put the tunnel token in `.env` as `CLOUDFLARE_TUNNEL_TOKEN=...`.
3. Run `docker compose --profile internet up -d`.
4. In Valu Dash, go to Settings → Remote access and switch it on.

Everyone still has to sign in, and repeated wrong passwords are locked out for 15 minutes. Leave the Amazon sign-in port (47824) closed to the Internet; you only need it at home during setup.

## The Mac / Windows app

On first launch it asks how to run:
- **Connect to a hub:** the Docker container on your server. You get everything, and the app switches between home and Internet addresses on its own.
- **Run on this computer:** no server needed. The hub runs inside the app (port 47826). It covers Amazon sign-in, devices, rooms, routines, broadcasts, Ring sign-in, alerts, snapshots, lights and sirens. Live video, 24/7 recording, AI and search need the hub. It runs while the app is open, and other screens on your Wi-Fi can use it in the meantime.

Switch modes any time from the menu-bar/tray icon.

## Settings file (move to another computer)

Settings → **Settings file** → **Export settings** saves a `.valudash` file. It holds people, rooms, layout, device photos, each screen's look, cameras, Nearby, and optionally the Amazon and Ring sign-ins. **Import settings…** on another computer or hub (or the **Import a settings file** link in the setup assistant) sets it up the same way. People who already sign in there stay. Don't run two copies with the same Ring sign-in at once.

## 3D House

Home → **3D House** builds the house from the Home Map's rooms and device positions. **Overview** turns and zooms the house. **Walk through** puts you at eye level: drag to look around, tap the floor to walk, or use the arrow keys / WASD. Lights glow when they're on. Tap any device to control it; a TV opens its remote. Change rooms with **Edit layout** on the Home Map.

## Other screens

- **Browser:** open `http://<server-ip>:47823`.
- **iPad/iPhone:** in Safari, use Share → Add to Home Screen.
- **Wall tablet or fridge:** add `?panel=1` for big buttons, the Glance widgets and a clock screensaver.

## Notes

- Amazon has no official API for this. Valu Dash uses `alexa-remote2`, the same unofficial connection Home Assistant's Alexa Media Player uses. When Amazon changes something, update the image.
- Amazon doesn't share your enabled-skills list, so the Skills page is empty when signed in. Routines that use skills still run.


## Contributing

Pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Each pull request must tick the box agreeing to the
Contributor License Agreement ([CLA.md](CLA.md)).

## License

Copyright © 2026 Daniel Holmstock (Valusoft). Licensed under the GNU Affero General Public License v3.0 — see
[LICENSE](LICENSE). If you run a modified version for others over a network, you must offer them its source code.
The Valu Dash name and app icons are not covered by the licence.
