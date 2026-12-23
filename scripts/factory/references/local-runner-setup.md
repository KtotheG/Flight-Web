# Local Self-Hosted Runner, Ollama & 5-Minute Watchdog Setup (WSL2 / Linux)

## 1. WSL2 Resource Bounds (`%USERPROFILE%\.wslconfig`)
Leave CPU and RAM headroom so interactive desktop workloads never starve:
```ini
[wsl2]
memory=16GB
processors=8
swap=4GB
```
Apply from Windows PowerShell with `wsl --shutdown`, then verify inside WSL via `nproc` and `free -h`.

## 2. Ollama `systemd` Drop-In (Pin Context Length & Secondary Drive Models)
Create `/etc/systemd/system/ollama.service.d/override.conf`:
```ini
[Service]
Environment="OLLAMA_HOST=127.0.0.1:11435"
Environment="OLLAMA_MODELS=/mnt/d/LocalAI/models"
Environment="OLLAMA_CONTEXT_LENGTH=8192"
Environment="OLLAMA_NUM_PARALLEL=1"
```
Reload and verify `100% GPU` residency:
```bash
sudo systemctl daemon-reload
sudo systemctl restart ollama
ollama ps
```

## 3. Isolated GitHub Actions Runner `systemd` Lanes
Install separate lanes in dedicated folders (`~/runners/ci`, `~/runners/control`, `~/runners/ai`) with labels `local-ci`, `local-control`, `local-ai`. The MSI lanes are labelled `flight-local` (CI), `flight-control`, and `flight-ai`; the v4.5 candidate-ci and worker templates default to the MSI labels and can target `local-*` hosts by setting repository variables FACTORY_CI_LABEL / FACTORY_AI_LABEL:
```bash
sudo ./svc.sh install
sudo ./svc.sh start
```
Pause or wake all lanes anytime with `scripts/runner-sleep-wake.sh pause` / `wake`.

## 4. 5-Minute Local Stall-Watchdog `systemd` User Timer ($0 Paid Minutes)
`~/.config/systemd/user/factory-watchdog.service`:
```ini
[Unit]
Description=Autonomous Factory Active Stall Watchdog

[Service]
Type=oneshot
Environment=REPO=<owner>/<repo>
Environment=MAX_AGE_MINUTES=45
ExecStart=/path/to/scripts/stall-watchdog.sh
```
`~/.config/systemd/user/factory-watchdog.timer`:
```ini
[Unit]
Description=Run Factory Stall Watchdog every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
```
Enable with `systemctl --user daemon-reload && systemctl --user enable --now factory-watchdog.timer`.
On Windows hosts, pair with a Windows Task Scheduler `At startup` action running `wsl.exe -d Ubuntu -- /bin/true` and set Windows **Sleep = Never** while active.
