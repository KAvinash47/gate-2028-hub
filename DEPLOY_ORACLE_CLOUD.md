# Deploy GATE 2028 Hub to Oracle Cloud (Always Free) + Spring Boot + PostgreSQL + PWA

Everything is packed into this single folder:
- **Frontend + PWA** (`index.html`, `tracker.html`, `syllabus.html`, `manifest.json`, `sw.js`, `sync.js`, `icons/`)
- **Backend** (`backend/` — Spring Boot 3.4.3 + Java 21 + Flyway + PostgreSQL 16)
- **Reverse Proxy + Auto HTTPS** (`Caddyfile` + `docker-compose.yml`)

> HTTPS is required for **"Install to phone home screen" (PWA)**. Caddy gives you automatic Let's Encrypt HTTPS for free — just point a free **DuckDNS** subdomain (`yourname.duckdns.org`) at your Oracle VM's public IP.

---

## Step 1: Create an Always Free Oracle Cloud VM
1. Sign in to **Oracle Cloud Console** (Home Region: Mumbai / Hyderabad).
2. **Compute → Instances → Create Instance**:
   - **Image:** Ubuntu **24.04** (or 22.04)
   - **Shape:** **VM.Standard.A1.Flex** (Ampere ARM — Always Free up to 4 OCPU / 24 GB RAM; **1–2 OCPU / 6–12 GB** is plenty!) *or* `VM.Standard.E2.1.Micro` (1 GB RAM — works too, just add 2 GB swap!).
   - **SSH Key:** Download your private `.key` file.
3. **Open Ports 80 & 443 in Oracle VCN Security List:**
   - Instance → Subnet → Default Security List → **Add Ingress Rules**:
     - Source CIDR `0.0.0.0/0`, TCP, Destination Port `80`
     - Source CIDR `0.0.0.0/0`, TCP, Destination Port `443`

## Step 2: Install Docker & Allow Firewall Ports on Ubuntu
SSH into your VM and run:
```bash
sudo apt update && sudo apt upgrade -y
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
# Open Ubuntu iptables firewall for HTTP/HTTPS
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo apt install -y iptables-persistent && sudo netfilter-persistent save
```
*(Log out and SSH back in so your user picks up the `docker` group.)*

## Step 3: Point a Free Domain at Your VM IP (for HTTPS + PWA)
1. Go to **duckdns.org** → create a free subdomain (e.g. `avinash-gate2028.duckdns.org`).
2. Paste your Oracle VM **Public IP** into DuckDNS and click **Update IP**.

## Step 4: Upload / Clone & Configure `.env`
```bash
git clone <your-repo-url> gate-2028-hub
cd gate-2028-hub
cp .env.example .env
nano .env
```
Fill in:
- `APP_DOMAIN=avinash-gate2028.duckdns.org`
- `DB_PASSWORD=` *(run `openssl rand -hex 20`)*
- `SYNC_ACCESS_KEY=` *(run `openssl rand -hex 24` — save this for your phone & laptop!)*
- `ALLOWED_ORIGINS=https://avinash-gate2028.duckdns.org`

## Step 5: Launch Everything in One Command
```bash
docker compose up -d --build
docker compose ps
curl https://avinash-gate2028.duckdns.org/api/health
```
Flyway automatically creates the PostgreSQL `user_app_state` table on startup!

## Step 6: Connect Laptop & Install PWA on Phone
1. Open **`https://avinash-gate2028.duckdns.org`** on your laptop (where your existing `localStorage` data is — or **Export JSON** first from your local copy and **Import JSON** once on the live domain!).
2. Click **`Saved locally`** in the top bar → enable **Cloud sync** → leave **Backend API URL blank** (same domain!) → paste your **`SYNC_ACCESS_KEY`** → click **Save sync settings**.
3. Your laptop automatically seeds PostgreSQL (`Cloud synced`).
4. Open the same URL on **Android Chrome** (or **iOS Safari**):
   - **Android:** Tap menu → **Install app** (or tap **Install on device** right inside the sync modal!).
   - **iOS Safari:** Share → **Add to Home Screen**.
   - Click **`Saved locally`** → enter the same `SYNC_ACCESS_KEY` → all Roadmap, Tracker, and Syllabus data syncs instantly!

---

## Adding Google Sign-In Later (Zero Schema Rewrite!)
1. Create an **OAuth 2.0 Web Client ID** in Google Cloud Console with your DuckDNS domain.
2. Add the **Google Identity Services** button inside `sync.js` and send `Authorization: Bearer <id_token>`.
3. Swap `SyncAuthFilter.java` to verify the Google ID token (`spring-boot-starter-oauth2-resource-server` or `google-api-client`) and bind `ownerId` to the verified Google `sub` claim.
4. Your existing PostgreSQL table (`user_app_state`) stays **100% intact**!
