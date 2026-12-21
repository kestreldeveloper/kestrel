#!/usr/bin/env python3
"""Launch day token address: a team-group admin sends a launchpad token's contract address to the bot and every
off-chain step runs once. Kestrel deploys no token: the team launches one on a launchpad, and this bot only checks it
on chain (read-only) and records it. Nothing here deploys, sends or signs on chain.

Two halves, two users (privilege separation):
  token_ca.py listen    the LISTENER (system user kestrel-tokenbot, kestrel-token-listen.service). Long-polls
                        getUpdates for the team group only. Accepts "/token 0x...", "/token@bot 0x..." or a bare 0x
                        address (also as a reply to the bot; "/token" alone gets a force_reply prompt) from a CURRENT
                        admin of the group (getChatAdministrators, read live). A non-admin who sends /token gets a short
                        refusal; a bare address from a non-admin, other chats, DMs and bots are ignored. Runs the
                        read-only chain checks, replies with the plain reason on a failure, and on a pass writes ONE
                        request to its spool file.
                        The same listener (Telegram allows one getUpdates consumer per token) answers anyone in the team
                        group: /help, /status and /roadmap (read-only views of a release runner's files, when one is
                        installed) and sets the bot's command menu for the team group (setMyCommands) when it starts.
  token_ca.py run [--dry-push]     the PIPELINE (root, kestrel-token-ca.service, started by kestrel-token-ca.path when
                        the spool file appears, through /usr/local/sbin/kestrel-token-ca). Treats the spool as untrusted:
                        checks the chat, the sender (admins read again), the address and every chain check itself, and
                        reads the spooled message again from Telegram (a reply to it returns the original), so the sender
                        id, chat, date and address must match what Telegram says, not what the listener wrote (L-6),
                        records the accepted address (runs once), then the steps below. --dry-push: every push must go
                        to a local bare repo and the public copy is skipped (rehearsals).
  token_ca.py resume [--dry-push]  root: continue after a failed step (finished steps are not repeated)
  token_ca.py status    what was accepted and which steps are done
  token_ca.py reset     root only: archive the state so a new address can be accepted
  token_ca.py check <0x address>   the read-only chain checks alone
  token_ca.py check-settings       exit 0 only when the settings file is complete

Settings (/etc/kestrel/token-ca.json, root-owned, no secrets; example next to this file): chain id 4663, the RPC, the
symbol (null until the team names the launchpad token: check-settings and the listener refuse until it is set).
decimals and totalSupply start null because the launchpad's facts are unknown before launch: then they are read on
chain at /token time and must be decimals 6..18 and a supply above 0. When set, they must match exactly.

Every address is written in its EIP-55 checksum form (pure-Python keccak-256 below). An address typed in mixed case
with a wrong checksum is refused as a likely typo; all-lower or all-upper input is accepted and checksummed.

Pipeline steps (each posted to the team group in plain words; state in $TL_HOME/state.json):
  pause      the release queue's pause wrapper, only when one is installed (remembers whether it was paused already)
  commit     in a scratch worktree of the server's checkout, as the release user, ONE signed commit with the address
             in CHANGELOG.md and the gitleaks allowlist (both required), and in each of these that has its slot:
             the deployment record (top-level "token" in app/deployments/<chain>.json), the README "Token address"
             line, the SECURITY.md "Token address" line, the site's token slot (web/src/data/token.ts). A file
             without its slot is left alone and named in the post.
  push       git push origin <commit>:refs/heads/main (plain fast-forward)
  armed (a release runner's ALLOW file and its publish-fix wrapper exist): publish-fix, queue-rebased, preflight
  not armed: local main follows (fast-forward), public copy (sync-public.py) only when the public repo is set up
             (settings sync.script and sync.state exist), else skipped with a note
  apienv     only when settings apiEnv is set (the app reads no token key today, so it is null by default and the
             step is skipped with a note): <key>=<address> in the API's env file (that key only, .bak-<ts> first,
             never printed; refused when another env file of the unit also sets the key), restart that one service,
             then health must be 200
  resume     the release queue's resume wrapper, only when this pipeline paused the queue
  live       the live site shows the address (skipped with a note when no siteUrl is set)
  owner      NOT automatic: the explorer check and the GitHub About box text. The exact lines are saved to
             $TL_HOME/owner-commands.txt and posted; nothing is run.
The bot token is read from a file and handed to curl in a config on stdin: never argv, never printed, never logged."""
import fcntl, json, os, re, shutil, subprocess, sys, time

E = os.environ.get
ADDR_RE = re.compile(r"0x[0-9a-fA-F]{40}")
CMD_RE = re.compile(r"^\s*(?:/token(?:@[A-Za-z0-9_]{1,64})?\s+)?(0x[0-9a-fA-F]{40})\s*$")
ASK_RE = re.compile(r"^\s*/token(?:@[A-Za-z0-9_]{1,64})?(?:\s.*)?$", re.S)
REREAD_MAX_AGE_S = 3600  # the pipeline starts seconds after the listener spools; an older message is not a live /token
ANON_ADMIN_BOT = 1087968824  # GroupAnonymousBot: "from" of a message an admin sends as the group itself
TOKEN_RE = re.compile(r"bot[0-9]{3,}:[A-Za-z0-9_-]{20,}")
STEPS_ARMED = ["pause", "commit", "push", "publishfix", "rebase", "preflight", "apienv", "resume", "live", "owner"]
STEPS_UNARMED = ["pause", "commit", "push", "follow", "public", "apienv", "resume", "live", "owner"]
SITE_CARD = "web/src/data/token.ts"  # the site's token slot, when the web lane adds one: this exact empty line
OLD_CARD = "export const tokenAddress: string | null = null;"
README_SLOT = ("**Token address:** not set yet. The team sends it with /token on launch day and the token bot "
               "(`app/scripts/token-ca/`) writes it here.")
SECURITY_SLOT = "- Token address: not set yet (the token bot writes it here at launch)."
GITLEAKS_LIST = 'description = "Public contract addresses'
DEC_MIN, DEC_MAX = 6, 18  # decimals read on chain when the settings leave them null


# ---------------------------------------------------------------- keccak-256 and EIP-55 (hashlib.sha3_256 is NOT keccak)
_RC = [0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000, 0x000000000000808B,
       0x0000000080000001, 0x8000000080008081, 0x8000000000008009, 0x000000000000008A, 0x0000000000000088,
       0x0000000080008009, 0x000000008000000A, 0x000000008000808B, 0x800000000000008B, 0x8000000000008089,
       0x8000000000008003, 0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
       0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008]
_ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
_M64 = (1 << 64) - 1


def _keccak_f(a):
    for rc in _RC:
        c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ (((c[(x + 1) % 5] << 1) | (c[(x + 1) % 5] >> 63)) & _M64) for x in range(5)]
        a = [[a[x][y] ^ d[x] for y in range(5)] for x in range(5)]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                r = _ROT[x][y]
                b[y][(2 * x + 3 * y) % 5] = (((a[x][y] << r) | (a[x][y] >> (64 - r))) & _M64) if r else a[x][y]
        a = [[b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
        a[0][0] ^= rc
    return a


def keccak256(data):
    """Ethereum's keccak-256 (original padding 0x01 ... 0x80, not SHA3's 0x06)."""
    rate = 136
    p = bytearray(data) + b"\x01"
    p += b"\x00" * ((-len(p)) % rate)
    p[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(p), rate):
        blk = p[off:off + rate]
        for i in range(rate // 8):
            a[i % 5][i // 5] ^= int.from_bytes(blk[8 * i:8 * i + 8], "little")
        a = _keccak_f(a)
    return b"".join(a[i % 5][i // 5].to_bytes(8, "little") for i in range(4))


def to_checksum(addr):
    """The EIP-55 form of a 0x address with 40 hex characters."""
    h = addr[2:].lower()
    k = keccak256(h.encode()).hex()
    return "0x" + "".join(ch.upper() if ch.isalpha() and int(k[i], 16) >= 8 else ch for i, ch in enumerate(h))


def normalise(addr):
    """(checksummed address, None) or (None, reason). Mixed case must already be a valid checksum (a typo guard)."""
    if not isinstance(addr, str) or not ADDR_RE.fullmatch(addr):
        return None, "that is not a 0x address with 40 hex characters"
    body = addr[2:]
    cs = to_checksum(addr)
    if body != body.lower() and body != body.upper() and cs != addr:
        return None, f"its mixed-case checksum is wrong (EIP-55 form: {cs}); check for a typo"
    return cs, None


def cfg():
    return {
        "settings": E("TL_SETTINGS", "/etc/kestrel/token-ca.json"),
        "home": E("TL_HOME", "/var/lib/kestrel-token-ca"),
        "spool": E("TL_SPOOL", "/var/lib/kestrel/token-listen/spool/request.json"),
        "listen_state": E("TL_LISTEN_STATE", "/var/lib/kestrel/token-listen/listen.json"),
        "sbin": E("TL_SBIN", "/usr/local/sbin"),
        "tg_api": E("TG_API", "https://api.telegram.org").rstrip("/"),
        "secrets": E("SECRETS_ENV", "/etc/kestrel/token-listen.env"),
        "systemctl": E("TL_SYSTEMCTL", "systemctl"),
        "wait_s": float(E("TL_WAIT_SCALE", "1")),
    }


C = cfg()
_S = None
# the listener's exits, read by kestrel-token-listen.service: a refused configuration (settings or credential) exits
# EX_CONFIG and stays stopped (RestartPreventExitStatus=78); a crash exits 1 and systemd restarts it (Restart=on-failure)
EX_CONFIG = 78


# ---------------------------------------------------------------- settings
def settings_problem(s):
    """None when the settings are complete, else one plain reason."""
    if not isinstance(s, dict):
        return f"{C['settings']} is missing or not a JSON object"
    if not isinstance(s.get("chainId"), int) or s["chainId"] <= 0:
        return "settings: chainId must be a whole number"
    if not isinstance(s.get("rpcUrl"), str) or not s["rpcUrl"].startswith(("https://", "http://127.0.0.1", "http://localhost")):
        return "settings: rpcUrl must be an https URL"
    if not isinstance(s.get("symbol"), str) or not re.fullmatch(r"[A-Za-z0-9]{1,16}", s["symbol"]):
        return "settings: symbol is not set (the launchpad token's ticker, without $, as the team names it)"
    dec = s.get("decimals")
    if dec is not None and (not isinstance(dec, int) or isinstance(dec, bool) or not DEC_MIN <= dec <= DEC_MAX):
        return f"settings: decimals must be null (read on chain at /token) or a whole number from {DEC_MIN} to {DEC_MAX}"
    ts = s.get("totalSupply")
    if ts is not None and (not isinstance(ts, str) or not re.fullmatch(r"[1-9][0-9]{0,77}", ts)):
        return "settings: totalSupply must be null (read on chain at /token) or the exact supply in base units as digits"
    if not isinstance(s.get("repoDir"), str) or not s["repoDir"]:
        return "settings: repoDir is not set"
    ae = s.get("apiEnv")
    if ae is not None and not isinstance(ae, dict):
        return "settings: apiEnv must be null or an object"
    for k in ("ownAddresses",):
        if not all(isinstance(a, str) and ADDR_RE.fullmatch(a) for a in s.get(k) or []):
            return f"settings: {k} holds something that is not an address"
    return None


def settings():
    global _S
    if _S is None:
        _S = load(C["settings"])
    return _S


def S(key, default=None):
    v = (settings() or {}).get(key)
    return default if v is None else v


def need_settings():
    why = settings_problem(settings())
    if why:
        sys.exit(f"token-ca: {why}. Nothing was done.")


def ticker():
    return "$" + S("symbol", "?")


def human_supply(ts, d):
    ts, d = int(ts), int(d)
    whole, frac = divmod(ts, 10 ** d) if d else (ts, 0)
    return f"{whole:,}" + (f".{str(frac).rjust(d, '0').rstrip('0')}" if frac else "")


# ---------------------------------------------------------------- small helpers
def scrub(s):
    return TOKEN_RE.sub("bot<hidden>", str(s))


def log(msg):
    print(f"[token-ca {time.strftime('%H:%M:%S', time.gmtime())}] {scrub(msg)}", flush=True)


def read_env(path, names=None):
    out = {}
    try:
        for line in open(path):
            line = line.strip()
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                if names is None or k in names:
                    out[k] = v.strip().strip("'\"")
    except OSError:
        pass
    return out


def load(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, obj, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=2, sort_keys=True)
        f.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


# ---------------------------------------------------------------- Telegram
class Bot:
    def __init__(self, token, chat):
        self.token, self.chat, self.username = token, str(chat), None

    def call(self, method, fields, timeout=30):
        """One Bot API call: the URL with the token goes to curl in a config on stdin; fields as --form-string."""
        cfgtxt = f'url = "{C["tg_api"]}/bot{self.token}/{method}"\n'
        args = []
        for k, v in fields.items():
            args += ["--form-string", f"{k}={v}"]
        try:
            r = subprocess.run(["curl", "-sS", "-m", str(int(timeout)), "-K", "-"] + args, input=cfgtxt,
                               capture_output=True, text=True, timeout=timeout + 15)
        except subprocess.TimeoutExpired:
            return {"ok": False, "description": "timeout"}
        try:
            return json.loads(r.stdout)
        except ValueError:
            return {"ok": False, "description": "no JSON answer (" + scrub(r.stderr.strip())[-120:] + ")"}

    def say(self, text, reply_to=None, markup=None):
        f = {"chat_id": self.chat, "text": text[:3800], "disable_web_page_preview": "true"}
        if markup:
            f["reply_markup"] = json.dumps(markup)
        if reply_to:
            f["reply_parameters"] = json.dumps({"message_id": int(reply_to), "allow_sending_without_reply": True})
        d = self.call("sendMessage", f)
        if not d.get("ok"):
            log(f"sendMessage failed: {str(d.get('description', ''))[:120]}")
        return d.get("ok", False)

    def reread(self, message_id):
        """The team-group message with this id, as Telegram itself returns it (L-6). The Bot API has no "get message",
        so the pipeline replies to it (allow_sending_without_reply false) and reads the reply's reply_to_message: the
        sender, chat, date and text come from Telegram, not from the spool. None when it is gone or not answered."""
        if not isinstance(message_id, int) or isinstance(message_id, bool):
            return None
        d = self.call("sendMessage", {"chat_id": self.chat, "text": "Second check: reading this request again from Telegram.",
                                      "disable_web_page_preview": "true",
                                      "reply_parameters": json.dumps({"message_id": message_id, "allow_sending_without_reply": False})})
        orig = (d.get("result") or {}).get("reply_to_message") if d.get("ok") else None
        return orig if isinstance(orig, dict) and orig.get("message_id") == message_id else None

    def admins(self):
        """Current human admins of the team group (user ids), read live. None when Telegram did not answer."""
        d = self.call("getChatAdministrators", {"chat_id": self.chat})
        if not d.get("ok"):
            return None
        return {m["user"]["id"] for m in d.get("result", []) if not m.get("user", {}).get("is_bot")}


def sender_is_admin(bot, msg):
    frm = msg.get("from") or {}
    sc = msg.get("sender_chat") or {}
    if frm.get("id") == ANON_ADMIN_BOT and str(sc.get("id")) == bot.chat:
        return True  # an admin posting anonymously as the group: only admins can
    if frm.get("is_bot") or not isinstance(frm.get("id"), int) or isinstance(frm.get("id"), bool):
        return False
    a = bot.admins()
    return bool(a) and frm["id"] in a


# ---------------------------------------------------------------- chain checks (read-only JSON-RPC)
def rpc(method, params):
    import urllib.request
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(S("rpcUrl"), data=body, headers={"Content-Type": "application/json", "User-Agent": "kestrel-token-ca/1"})
    with urllib.request.urlopen(req, timeout=20) as r:
        d = json.load(r)
    if "error" in d:
        raise RuntimeError(str(d["error"].get("message", d["error"]))[:120])
    return d["result"]


def eth_call(addr, sel):
    return rpc("eth_call", [{"to": addr, "data": sel}, "latest"])


def decode_string(h):
    b = bytes.fromhex(h[2:]) if h and h != "0x" else b""
    if len(b) >= 64:
        off = int.from_bytes(b[:32], "big")
        if off + 32 <= len(b):
            n = int.from_bytes(b[off:off + 32], "big")
            if off + 32 + n <= len(b):
                return b[off + 32:off + 32 + n].decode("utf-8", "replace")
    if len(b) == 32:  # old tokens return bytes32
        return b.rstrip(b"\0").decode("utf-8", "replace")
    return None


def _addresses_in(obj, out):
    if isinstance(obj, str):
        for a in ADDR_RE.findall(obj):
            out.add(a.lower())
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _addresses_in(k, out)
            _addresses_in(v, out)
    elif isinstance(obj, list):
        for v in obj:
            _addresses_in(v, out)


def known_addresses():
    """Kestrel's own addresses (the token must not be one of them): every address in the deployment record and the
    deploy config of the chain (contracts, roles, Safes, external tokens), plus settings ownAddresses (USDG, Permit2,
    the price feed, the fee Safe, team wallets)."""
    out = set()
    cid = S("chainId")
    for rel in S("ownAddressFiles", [f"app/deployments/{cid}.json", f"contracts/config/{cid}.json"]):
        d = load(os.path.join(S("repoDir", "/nonexistent"), rel))
        if isinstance(d, dict):
            d = json.loads(json.dumps(d))
            d.pop("token", None)
        if d is not None:
            _addresses_in(d, out)
    _addresses_in(S("ownAddresses", []), out)
    out.discard("0x" + "0" * 40)
    return out


def _uint(h):
    return int(h, 16) if isinstance(h, str) and h not in ("0x", "") else None


def token_facts(addr):
    """(None, facts) when the address passes every check, else (one plain reason, None). Read-only.
    decimals and totalSupply are compared with the settings when set; when null they are read here and must be
    decimals 6..18 and a supply above 0. facts: decimals, totalSupply (digits), name (None when unreadable)."""
    want_cid, want_sym, want_dec, want_ts = S("chainId"), S("symbol"), S("decimals"), S("totalSupply")
    name = S("chainName", "Robinhood Chain")
    addr, bad = normalise(addr)
    if bad:
        return bad, None
    if int(addr, 16) == 0:
        return "that is the zero address", None
    if addr.lower() in known_addresses():
        return f"that is one of Kestrel's own addresses (a contract, a Safe, a role or a payment token), not the {ticker()} token", None
    try:
        cid = int(rpc("eth_chainId", []), 16)
        if cid != want_cid:
            return f"the RPC answered chain {cid}, not {name} {want_cid}; nothing was checked", None
        if rpc("eth_getCode", [addr, "latest"]) in ("0x", "0x0", ""):
            return f"there is no contract at {addr} on {name} (no code). Check the address and the chain", None
        sym = decode_string(eth_call(addr, "0x95d89b41"))
        if sym != want_sym:
            return (f"its symbol is {sym!r}, not {want_sym!r}" if sym is not None
                    else f"it has no readable symbol(), so it is not the {ticker()} token"), None
        dec = _uint(eth_call(addr, "0x313ce567"))
        if dec is None:
            return "its decimals are unreadable", None
        if want_dec is not None and dec != want_dec:
            return f"its decimals are {dec}, not {want_dec}", None
        if want_dec is None and not DEC_MIN <= dec <= DEC_MAX:
            return f"its decimals are {dec}, outside {DEC_MIN} to {DEC_MAX}", None
        ts = _uint(eth_call(addr, "0x18160ddd"))
        if ts is None:
            return "its total supply is unreadable", None
        if want_ts is not None and ts != int(want_ts):
            return f"its total supply is {ts} base units, not {want_ts} ({human_supply(want_ts, dec)} tokens)", None
        if ts <= 0:
            return "its total supply is 0", None
        try:
            tname = decode_string(eth_call(addr, "0x06fdde03"))
        except Exception:  # noqa: BLE001 - name() is optional
            tname = None
    except Exception as e:  # noqa: BLE001
        return f"the chain could not be read right now ({str(e)[:100]}); nothing was changed. Send the address again in a minute", None
    return None, {"decimals": dec, "totalSupply": str(ts), "name": tname, "address": addr}


def chain_checks(addr):
    """None when the address passes every check, else one plain reason. Read-only."""
    return token_facts(addr)[0]


def facts_line(f):
    return (f"contract on {S('chainName', 'Robinhood Chain')} {S('chainId')}, symbol {S('symbol')}, {f['decimals']} decimals, "
            f"supply {human_supply(f['totalSupply'], f['decimals'])}")


# ---------------------------------------------------------------- team commands (same listener, same getUpdates)
# crypto-telegram-ops "Team bot with commands": anyone in the team group may ask /help, /status and /roadmap (only
# /token is admins only). Telegram allows ONE getUpdates consumer per bot token, so this listener answers them too.
# Read-only: the release runner's own files (release.py STATE_DIR: schedule.json, state.json, PAUSE) and its armed flag.
# Every time is UTC first, then the team's zone and the owner's (the same format as the runner's posts). The logs keep
# the message id and one word, never the text.
TEAM_RE = re.compile(r"^\s*/(help|status|roadmap)(?:@([A-Za-z0-9_]{1,64}))?(?:\s.*)?$", re.S)
TEAM_LIMIT, TEAM_WINDOW = 5, 60  # answers per person per minute; more are ignored silently
TEAM_COMMANDS = [("help", "what this bot answers"), ("status", "is the release runner running, paused or not armed"),
                 ("roadmap", "the roadmap link and the next 3 updates"), ("token", "admins only, launch day: the token address")]
_asked = {}


def _now():
    return time.time()


def parse_iso(t):
    import calendar
    return calendar.timegm(time.strptime(t, "%Y-%m-%dT%H:%M:%SZ"))


def zones(t):
    """'15:00 UTC Tue Dec 1 (18:00 MSK, 10:00 AM EST Tue Dec 1)', the same text as release.py zones()."""
    import datetime as dt
    from zoneinfo import ZoneInfo
    u = dt.datetime.fromtimestamp(parse_iso(t) if isinstance(t, str) else t, dt.timezone.utc)
    team = u.astimezone(ZoneInfo(S("teamTz", "Europe/Moscow")))
    own = u.astimezone(ZoneInfo(S("ownerTz", "America/New_York")))

    def day(x):
        return f"{x:%a %b} {x.day}"
    return (f"{u:%H:%M} UTC {day(u)} ({team:%H:%M} {team.tzname()}, "
            f"{own.hour % 12 or 12}:{own:%M %p} {own.tzname()} {day(own)})")


def runner_view():
    """What the team may know about the release runner, from its own files. Never raises."""
    home = S("releaseHomeDir", "/var/lib/kestrel-release/state")
    v = {"armed": os.path.exists(S("releaseArmedFlag", "/etc/kestrel-release/ALLOW_REAL_RELEASE")), "paused": None, "slots": None}
    try:
        with open(os.path.join(home, "PAUSE")) as f:
            why = f.read().strip()
        m = re.match(r"^paused by hand at \S+:\s*(.*)$", why)
        why = (m.group(1) if m else why) or "no reason given"
        v["paused"] = re.sub(r"[^A-Za-z0-9 .,:_/()-]", "", why)[:150].rstrip(". ")
    except OSError:
        pass
    sched, st = load(os.path.join(home, "schedule.json")), load(os.path.join(home, "state.json"))
    try:
        v["slots"] = [{"n": int(u["slot"]), "title": re.sub(r"\s+", " ", str(u.get("title") or ""))[:100], "at": u["at"],
                       "status": str((st.get("slots") or {}).get(str(u["slot"]), {}).get("status") or "pending")}
                      for u in sched["slots"]]
    except (TypeError, KeyError, ValueError, AttributeError):
        v["slots"] = None
    return v


def update_label(u):
    return f"Update {u['n']}" + (f", {u['title']}" if u["title"] else "")


def mode_line(v):
    if v["paused"]:
        return f"Paused: {v['paused']}. No update goes out until it is resumed."
    if not v["armed"]:
        return "Not armed yet: no update goes out until the lead arms the runner."
    return "Running: updates go out on their own at their times."


def team_help():
    return ("Commands for everyone in this group:\n/status: is the release runner running, paused or not armed, how many "
            "updates are out and what comes next\n/roadmap: the roadmap link and the next 3 updates, times in UTC, "
            "the team's zone and the owner's\n/help: this list\nGroup admins only, on launch day: /token followed by the token's "
            "contract address.")


def team_status():
    v = runner_view()
    out = [mode_line(v)]
    sl = v["slots"]
    if sl is None:
        out.append("No release schedule is readable on this server, so there is nothing to report on updates. "
                   "An admin can check the service with deploy.sh --check.")
        return "\n".join(out)
    by = lambda s: [u for u in sl if u["status"] == s]  # noqa: E731
    out.append(f"Released {len(by('released'))} of {len(sl)}.")
    for u in by("in_progress"):
        out.append(f"Going out now: {update_label(u)}.")
    nxt = next(iter(by("pending")), None)
    if nxt:
        late = parse_iso(nxt["at"]) <= _now()
        out.append(f"Next: {update_label(nxt)}, " + (f"due since {zones(nxt['at'])}." if late else f"at {zones(nxt['at'])}."))
    else:
        out.append("Next: no update is waiting.")
    held = by("held")
    out.append(("Held: " + "; ".join(update_label(u) for u in held) + ". A held update is not released; the others continue.")
               if held else "Held: none.")
    rb = [u for u in sl if u["status"] in ("rolled_back", "rollback_failed")]
    if rb:
        out.append("Rolled back: " + "; ".join(update_label(u) for u in rb) + ". The lead is on it.")
    return "\n".join(out)


def team_roadmap():
    v = runner_view()
    url = S("roadmapUrl")
    out = ["Roadmap: " + (url or "no roadmap link is set yet")]
    if v["slots"] is None:
        out.append("I cannot read the update times on this server right now.")
        return "\n".join(out)
    nxt = [u for u in v["slots"] if u["status"] == "pending"][:3]
    if nxt:
        out.append("Next updates:")
        out += [f"{update_label(u)}: {zones(u['at'])}" for u in nxt]
    else:
        out.append("No more updates are waiting right now.")
    if v["paused"]:
        out.append("Updates are paused right now, so these times can move.")
    elif not v["armed"]:
        out.append("The runner is not armed yet, so these are the planned times; nothing goes out until the lead arms it.")
    return "\n".join(out)


def team_command(bot, text):
    """The command name when this text is a team command for this bot, else None."""
    m = TEAM_RE.match(text)
    if not m:
        return None
    if m.group(2) and (not getattr(bot, "username", None) or m.group(2).lower() != bot.username.lower()):
        return None  # addressed to another bot (or this bot's name is unknown)
    return m.group(1)


def team_allowed(uid):
    now, seen = _now(), [t for t in _asked.get(uid, []) if _now() - t < TEAM_WINDOW]
    if len(seen) >= TEAM_LIMIT:
        _asked[uid] = seen
        return False
    _asked[uid] = seen + [now]
    return True


def team_setup(bot):
    """At listener start: learn this bot's username (getMe) and set its command menu in the team group only."""
    d = bot.call("getMe", {})
    bot.username = (d.get("result") or {}).get("username") if d.get("ok") else None
    if not bot.username:
        log(f"getMe failed: {str(d.get('description', ''))[:120]}; only bare commands are answered")
    d = bot.call("setMyCommands", {"commands": json.dumps([{"command": c, "description": t} for c, t in TEAM_COMMANDS]),
                                   "scope": json.dumps({"type": "chat", "chat_id": int(bot.chat)})})
    if not d.get("ok"):
        log(f"setMyCommands failed: {str(d.get('description', ''))[:120]}")


# ---------------------------------------------------------------- the listener (unprivileged)
def accepted_address():
    st = load(os.path.join(C["home"], "state.json"), {}) or {}
    return st.get("address")


def listener_handle(bot, msg, started):
    """One message. Returns a short word for the tests: ignored | answered | asked | refused | failed | spooled."""
    chat = msg.get("chat") or {}
    if str(chat.get("id")) != bot.chat or chat.get("type") not in ("group", "supergroup"):
        return "ignored"
    text = msg.get("text") if isinstance(msg.get("text"), str) else ""
    cmd = team_command(bot, text)
    if cmd:
        frm = msg.get("from") or {}
        if int(msg.get("date", 0) or 0) < started - 600 or frm.get("is_bot") or not team_allowed(frm.get("id")):
            return "ignored"
        bot.say({"help": team_help, "status": team_status, "roadmap": team_roadmap}[cmd](), reply_to=msg.get("message_id"))
        return "answered"
    m = CMD_RE.match(text)
    if not m and not ASK_RE.match(text):
        return "ignored"
    if int(msg.get("date", 0) or 0) < started - 600:
        return "ignored"  # an old message from before the listener started: never acted on
    if not sender_is_admin(bot, msg):
        frm = msg.get("from") or {}
        if ASK_RE.match(text) and not frm.get("is_bot") and team_allowed(frm.get("id")):
            bot.say("Refused: only admins of this group can set the token address. Ask an admin to send it.",
                    reply_to=msg.get("message_id"))
            return "refused"
        return "ignored"  # a bare address from a member, or a bot: never answered
    if not m:
        bot.say(f"What is the {ticker()} contract address? Reply to this message with it (0x followed by 40 characters). "
                "Only group admins can set it.", reply_to=msg.get("message_id"),
                markup={"force_reply": True, "selective": True, "input_field_placeholder": f"0x... (the {ticker()} address)"})
        return "asked"
    addr, mid = m.group(1), msg.get("message_id")
    norm, bad = normalise(addr)
    if bad:
        bot.say(f"Not accepted: {addr}: {bad}. Nothing was changed.", reply_to=mid)
        return "failed"
    addr = norm
    done = accepted_address()
    if done:
        bot.say(f"Refused: the {ticker()} address was already accepted ({done}). The launch steps run once. "
                "To start again an admin runs, as root on the server: kestrel-token-ca reset", reply_to=mid)
        return "refused"
    if os.path.exists(C["spool"]):
        bot.say("Refused: an address is already being handled. Wait for its messages.", reply_to=mid)
        return "refused"
    why, facts = token_facts(addr)
    if why:
        bot.say(f"Not accepted: {addr}: {why}. Nothing was changed.", reply_to=mid)
        return "failed"
    frm = msg.get("from") or {}
    req = {"address": addr, "chat_id": bot.chat, "message_id": mid, "from_id": frm.get("id"),
           "sender_chat_id": (msg.get("sender_chat") or {}).get("id"), "date": msg.get("date"), "spooledAt": int(time.time())}
    save(C["spool"], req, mode=0o644)
    bot.say(f"Checks passed for {addr}: {facts_line(facts)}. The launch steps start now; each one is posted here.", reply_to=mid)
    return "spooled"


def cmd_listen(once=False):
    cred = os.path.join(E("CREDENTIALS_DIRECTORY", ""), "tg.env") if E("CREDENTIALS_DIRECTORY") else E("TL_LISTEN_ENV", "")
    env = read_env(cred, ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"))
    if not env.get("TELEGRAM_BOT_TOKEN") or not env.get("TELEGRAM_CHAT_ID"):
        print("token_ca listen: refused: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing in the credential file", file=sys.stderr)
        return EX_CONFIG
    bot = Bot(env["TELEGRAM_BOT_TOKEN"], env["TELEGRAM_CHAT_ID"])
    started = int(time.time())
    st = load(C["listen_state"], {}) or {}
    team_setup(bot)
    log("listening (team group only): /token for admins, /help /status /roadmap for everyone")
    while True:
        poll = 0 if once else 50
        d = bot.call("getUpdates", {"offset": st.get("offset", 0), "timeout": poll, "allowed_updates": '["message"]'}, timeout=poll + 20)
        if not d.get("ok"):
            desc = str(d.get("description", ""))[:120]
            log(f"getUpdates: {desc}" + (" (another getUpdates consumer or a webhook uses this token)" if "onflict" in desc else ""))
            if once:
                return 1
            time.sleep(30)
            continue
        for u in d.get("result", []):
            st["offset"] = int(u["update_id"]) + 1
            save(C["listen_state"], st, mode=0o600)  # before acting: a message is never handled twice
            msg = u.get("message")
            if msg:
                try:
                    word = listener_handle(bot, msg, started)
                except Exception as e:  # noqa: BLE001
                    word = f"error {type(e).__name__}"
                if word != "ignored":
                    log(f"message {msg.get('message_id')}: {word}")
        if once:
            return 0


# ---------------------------------------------------------------- the pipeline (root)
class StepFail(Exception):
    pass


def run(cmd, cwd=None, rel=False, timeout=3600, env=None, inp=None, raw=False):
    """(exit, output). rel=True runs as the release user when we are root. raw=True: stdout only, unchanged."""
    if rel and os.geteuid() == 0:
        cmd = ["runuser", "-u", S("releaseUser", "kestrel"), "--"] + cmd
    e = dict(os.environ)
    e.update(env or {})
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=e, input=inp)
        if raw:
            return r.returncode, r.stdout
        return r.returncode, scrub((r.stdout or "") + (r.stderr or ""))
    except subprocess.TimeoutExpired:
        return 124, f"timed out after {timeout} s"
    except OSError as ex:
        return 127, str(ex)


def git(*a, cwd=None, ok=False, env=None):
    code, out = run(["git", "-c", "safe.directory=*"] + list(a), cwd=cwd or S("repoDir"), rel=True, timeout=600, env=env)
    if code and not ok:
        raise StepFail(f"git {a[0]} failed: {out.strip()[-300:]}")
    return out.strip() if not code else None


def wrapper_path(name):
    return os.path.join(C["sbin"], name)


def sbin(name, *args, tries=1, wait=60):
    """A root wrapper of the release runner. Exit 75 (nothing switched) and a busy lock are tried again."""
    code, out = 1, ""
    for i in range(tries):
        code, out = run([wrapper_path(name)] + list(args), timeout=4 * 3600)
        if code == 0:
            return out
        busy = code == 75 or "holds the lock" in out or "is being released" in out
        if not busy or i == tries - 1:
            break
        time.sleep(wait * C["wait_s"])
    raise StepFail(f"{name} {' '.join(args)} exited {code}: {out.strip()[-300:]}")


# ---- the file edits (pure functions; each refuses rather than guess)
def _canon(text, what):
    d = json.loads(text)
    if json.dumps(d, indent=2, ensure_ascii=False) + "\n" != text:
        raise StepFail(f"{what} is not in the expected format (2-space JSON)")
    return d


def _with_token(d, addr, what):
    if "token" in d:
        raise StepFail(f"{what} already names a token address ({d['token']})")
    out = {}
    for k, v in d.items():
        out[k] = v
        if k == "chainId":
            out["token"] = addr
    if "token" not in out:
        raise StepFail(f"{what} has no chainId")
    return out


def edit_record(text, addr, cid):
    what = f"app/deployments/{cid}.json"
    d = _canon(text, what)
    if d.get("chainId") != cid:
        raise StepFail(f"{what} names chain {d.get('chainId')}")
    recorded = set()
    _addresses_in(d, recorded)
    if addr.lower() in recorded:
        raise StepFail("the token address is one of the recorded contracts")
    return json.dumps(_with_token(d, addr, what), indent=2, ensure_ascii=False) + "\n"


def edit_card(text, addr):
    if text.count(OLD_CARD) != 1:
        raise StepFail(f"{SITE_CARD} no longer has the empty tokenAddress line: the address was not placed")
    return text.replace(OLD_CARD, f'export const tokenAddress: string | null = "{addr}";')


def explorer(addr):
    return S("explorerAddressUrl", "https://robinhoodchain.blockscout.com/address/") + addr


def edit_readme(text, addr, cid):
    if text.count(README_SLOT) != 1:
        raise StepFail("README.md has no single empty 'Token address' line: the address was not placed")
    return text.replace(README_SLOT, f"**Token address:** {ticker()} is [`{addr}`]({explorer(addr)}) on "
                                     f"{S('chainName', 'Robinhood Chain')} (`{cid}`), launched by the team on a launchpad "
                                     "and checked on chain at launch.")


def edit_security(text, addr, cid):
    if text.count(SECURITY_SLOT) != 1:
        raise StepFail("SECURITY.md has no single empty 'Token address' line: the address was not placed")
    return text.replace(SECURITY_SLOT, f"- Token address: `{addr}` on {S('chainName', 'Robinhood Chain')} `{cid}`, "
                                       "launched by the team on a launchpad. It is not one of the reviewed contracts "
                                       "and no Kestrel contract or service holds or calls it.")


def edit_gitleaks(text, addr, cid):
    i = text.find(GITLEAKS_LIST)
    m = re.compile(r"^regexes = \[\n(.*?)^\]\n", re.M | re.S).search(text, i) if text.count(GITLEAKS_LIST) == 1 else None
    if not m:
        raise StepFail(".github/gitleaks.toml has no single 'Public contract addresses' allowlist in the expected form")
    line = f"  '''^{addr}$''',  # {ticker()} launchpad token, chain {cid} (written by the token bot)\n"
    return text[:m.end(1)] + line + text[m.end(1):]


def edit_changelog(text, addr, cid):
    anchor = "## [Unreleased]\n\n"
    if text.count(anchor) != 1:
        raise StepFail("CHANGELOG.md has no single '## [Unreleased]' section")
    item = (f"- {ticker()} launchpad token contract address on {S('chainName', 'Robinhood Chain')} (`{cid}`): `{addr}`, "
            "checked on chain at launch.\n")
    i = text.index(anchor) + len(anchor)
    if text.startswith("### Added\n\n", i):
        j = i + len("### Added\n\n")
        return text[:j] + item + text[j:]
    return text[:i] + "### Added\n\n" + item + "\n" + text[i:]


REQUIRED = [".github/gitleaks.toml", "CHANGELOG.md"]


def _read(wt, p):
    try:
        return open(os.path.join(wt, p)).read()
    except OSError:
        return None


def slots(wt, cid):
    """{optional file: True when it exists and holds its empty slot}. Required files are not listed."""
    rec, readme, sec, card = (_read(wt, p) for p in (f"app/deployments/{cid}.json", "README.md", "SECURITY.md", SITE_CARD))
    return {f"app/deployments/{cid}.json": rec is not None, "README.md": bool(readme) and readme.count(README_SLOT) == 1,
            "SECURITY.md": bool(sec) and sec.count(SECURITY_SLOT) == 1, SITE_CARD: bool(card) and card.count(OLD_CARD) == 1}


def files_for(wt, cid):
    return REQUIRED + [p for p, ok in slots(wt, cid).items() if ok]


def only_checksummed(out, addr):
    """Every copy written is the EIP-55 form, and no other casing of it is left anywhere in the edited files."""
    return all(addr in t and addr.lower() not in t.replace(addr, "").lower() for t in out.values())


def make_edits(wt, addr, cid):
    """Every file of the one commit, edited from the worktree wt (as text; written back by the release user)."""
    out = {}
    for p in REQUIRED:
        t = _read(wt, p)
        if t is None:
            raise StepFail(f"{p} does not exist on main")
        out[p] = edit_gitleaks(t, addr, cid) if p.endswith("gitleaks.toml") else edit_changelog(t, addr, cid)
    fn = {f"app/deployments/{cid}.json": lambda t: edit_record(t, addr, cid), "README.md": lambda t: edit_readme(t, addr, cid),
          "SECURITY.md": lambda t: edit_security(t, addr, cid), SITE_CARD: lambda t: edit_card(t, addr)}
    for p, ok in slots(wt, cid).items():
        if ok:
            out[p] = fn[p](_read(wt, p))
    if not only_checksummed(out, addr):
        raise StepFail("an edited file does not hold only the EIP-55 form of the address")
    return out


def write_as_rel(path, text):
    code, out = run(["tee", path], rel=True, inp=text, timeout=60)
    if code:
        raise StepFail(f"cannot write {path}: {out[-120:]}")


class Pipeline:
    def __init__(self):
        self.path = os.path.join(C["home"], "state.json")
        self.st = load(self.path, {}) or {}
        env = read_env(C["secrets"], ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"))
        self.bot = Bot(env.get("TELEGRAM_BOT_TOKEN", ""), env.get("TELEGRAM_CHAT_ID", ""))
        self.facts = None

    def save(self):
        save(self.path, self.st)

    def post(self, text):
        log(text)
        if self.bot.token and self.bot.chat:
            self.bot.say(text)

    # -- accept a spooled request (untrusted input)
    def take_spool(self):
        p = C["spool"]
        if os.path.islink(p):  # never followed; removed so the path unit does not start again and again
            os.unlink(p)
            return {"_bad": "request file is a symlink"}
        try:
            fd = os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError:
            return None
        with os.fdopen(fd) as f:
            raw = f.read(4097)
        try:
            os.unlink(p)
        except OSError:
            pass
        if len(raw) > 4096:
            return {"_bad": "request file too large"}
        try:
            r = json.loads(raw)
        except ValueError:
            return {"_bad": "request file is not JSON"}
        return r if isinstance(r, dict) else {"_bad": "request file is not an object"}

    def validate(self, r):
        if r.get("_bad"):
            return r["_bad"]
        if not (self.bot.token and self.bot.chat):
            return "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not in the secrets file"
        if str(r.get("chat_id")) != self.bot.chat:
            return "the request is not from the team group"
        addr, bad = normalise(r.get("address"))
        if bad:
            return "the request has no valid address"
        r["address"] = addr
        fid = r.get("from_id")
        anon = fid == ANON_ADMIN_BOT and str(r.get("sender_chat_id")) == self.bot.chat
        if not anon:
            admins = self.bot.admins()
            if admins is None:
                return "Telegram did not answer the admin check"
            if not isinstance(fid, int) or isinstance(fid, bool) or fid not in admins:
                return "the sender is not an admin of the team group (checked again)"
        why = self.same_as_telegram(r)
        if why:
            return why
        why, self.facts = token_facts(addr)
        return why

    def same_as_telegram(self, r):
        """L-6: the spool is written by the unprivileged listener, so its from_id, chat and address are claims. Read the
        message again from Telegram and require the same chat, sender (and sender chat), a recent date, and text that is
        a /token (or bare) address equal to the spooled one. None when it matches, else the reason."""
        orig = self.bot.reread(r.get("message_id"))
        if orig is None:
            return "the request's message could not be read again from Telegram"
        if str((orig.get("chat") or {}).get("id")) != self.bot.chat:
            return "the request's message is not in the team group (read again from Telegram)"
        frm, sc = orig.get("from") or {}, orig.get("sender_chat") or {}
        if frm.get("id") != r.get("from_id") or isinstance(frm.get("id"), bool):
            return "the request's sender does not match the message on Telegram"
        if frm.get("id") == ANON_ADMIN_BOT and str(sc.get("id")) != self.bot.chat:
            return "the request's sender does not match the message on Telegram"
        if frm.get("is_bot") and frm.get("id") != ANON_ADMIN_BOT:
            return "the request's message was sent by a bot"
        date = orig.get("date")
        if not isinstance(date, int) or isinstance(date, bool) or date < int(time.time()) - REREAD_MAX_AGE_S:
            return "the request's message is too old"
        m = CMD_RE.match(orig.get("text") if isinstance(orig.get("text"), str) else "")
        if not m or normalise(m.group(1))[0] != r["address"]:
            return "the request's address does not match the message on Telegram"
        return None

    def accept(self, dry_push=False):
        r = self.take_spool()
        if r is None:
            log("no request in the spool")
            return 0
        mid = r.get("message_id") if isinstance(r.get("message_id"), int) else None
        if self.st.get("address"):
            if self.bot.token and str(r.get("chat_id")) == self.bot.chat:
                self.bot.say(f"Refused: the {ticker()} address was already accepted ({self.st['address']}). The launch steps run once.", reply_to=mid)
            log("request refused: an address was already accepted")
            return 1
        why = self.validate(r)
        if why:
            log(f"request refused: {why}")
            if self.bot.token and str(r.get("chat_id")) == self.bot.chat:
                self.bot.say(f"Not accepted on the second check: {why}. Nothing was changed.", reply_to=mid)
            return 1
        armed = os.path.exists(S("allowFile", "/etc/kestrel-release/ALLOW_REAL_RELEASE")) and os.access(wrapper_path("kestrel-publish-fix"), os.X_OK)
        self.st = {"address": r["address"], "chainId": S("chainId"), "acceptedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                   "request": r, "mode": "armed" if armed else "unarmed", "done": [], "facts": self.facts,
                   "dryPush": bool(dry_push)}
        self.save()
        self.post(f"Launch steps started for {ticker()} {r['address']} (release runner "
                  f"{'armed: the fix path' if armed else 'not armed: the short path'}).")
        return self.steps()

    # -- the steps
    def steps(self):
        order = STEPS_ARMED if self.st["mode"] == "armed" else STEPS_UNARMED
        for name in order:
            if name in self.st["done"]:
                continue
            try:
                note = getattr(self, "s_" + name)()
            except StepFail as e:
                self.st["failed"] = {"step": name, "why": scrub(str(e))[-400:]}
                self.save()
                self.post(f"Launch step '{name}' FAILED: {e}. Nothing after it ran. Fix the cause, then as root on the server: "
                          "kestrel-token-ca resume")
                return 1
            self.st["done"].append(name)
            self.st.pop("failed", None)
            self.save()
            if note:
                self.post(note)
        self.st["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.save()
        self.post(f"Launch steps finished for {ticker()} {self.st['address']}. Left for the owner: the explorer check and the "
                  "About box (the lines above).")
        return 0

    def s_pause(self):
        if not os.access(wrapper_path("kestrel-release-pause"), os.X_OK):
            self.st["wasPaused"] = None
            return "No release queue is installed on this server: nothing to pause."
        rh = S("releaseHomeDir", "/var/lib/kestrel-release/state")  # release.py STATE_DIR, where its PAUSE file lives
        self.st["wasPaused"] = os.path.exists(os.path.join(rh, "PAUSE"))
        # the wrapper announces the pause to the team with this reason; a pass holding the runner lock is waited for
        sbin("kestrel-release-pause", "the token address", tries=30)
        deadline = time.time() + 2 * 3600 * C["wait_s"]
        while True:  # a release already running finishes first
            ups = (load(os.path.join(rh, "state.json"), {}) or {}).get("updates", {})
            busy = [k for k, v in ups.items() if isinstance(v, dict) and v.get("status") == "in_progress"]
            if not busy:
                break
            if time.time() > deadline:
                raise StepFail(f"{busy[0]} is still being released after 2 hours")
            time.sleep(30 * C["wait_s"])
        return "Release queue paused" + (" (it was paused already)." if self.st["wasPaused"] else ".")

    def ident(self, origin, wt):
        """The commit identity and signing key, passed explicitly (a server user may have none in its config). The
        repo's own settings win; else settings signingKey and the author of private main's last commit."""
        key = git("config", "--get", "user.signingkey", cwd=wt, ok=True) or S("signingKey", "")
        if not key or not os.path.exists(os.path.expanduser(key)):
            raise StepFail(f"no signing key for the commit: '{key}' does not exist (set signingKey in the settings)")
        name = git("config", "--get", "user.name", cwd=wt, ok=True) or git("log", "-1", "--format=%an", origin, cwd=wt)
        mail = git("config", "--get", "user.email", cwd=wt, ok=True) or git("log", "-1", "--format=%ae", origin, cwd=wt)
        if not name or not mail:
            raise StepFail("no commit name or email: neither the repo config nor private main's last commit has one")
        return ["-c", "gpg.format=ssh", "-c", f"user.signingkey={key}", "-c", f"user.name={name}", "-c", f"user.email={mail}"]

    def s_commit(self):
        addr, cid = self.st["address"], self.st["chainId"]
        wt = S("workDir", "/var/lib/kestrel-build/token-ca-work")
        if git("status", "--porcelain", "--untracked-files=no") != "":
            raise StepFail(f"{S('repoDir')} has uncommitted changes")
        git("fetch", "-q", "origin")
        main, origin = git("rev-parse", "main"), git("rev-parse", "origin/main")
        if main != origin:
            raise StepFail(f"private main {origin[:10]} is not the runner's main {main[:10]}: a fix is half published")
        git("worktree", "remove", "--force", wt, ok=True)
        git("worktree", "prune")
        git("worktree", "add", "-q", "--detach", wt, origin)
        files = files_for(wt, cid)
        for path, text in make_edits(wt, addr, cid).items():
            write_as_rel(os.path.join(wt, path), text)
        git("add", "--", *files, cwd=wt)
        f = self.st.get("facts") or {}
        msg = (f"feat(launch): record the {ticker()} token contract address {addr}\n\nThe team launched {ticker()} on a "
               f"launchpad on {S('chainName', 'Robinhood Chain')} ({cid}) at {addr} ({f.get('decimals')} decimals, supply "
               f"{f.get('totalSupply')} base units, checked on chain). Named in: {', '.join(files)}.")
        # the repo's own hooks run (public guard, commit-msg): never bypassed
        git(*self.ident(origin, wt), "-c", "commit.gpgsign=true", "commit", "-q", "-S", "-m", msg, cwd=wt)
        sha = git("rev-parse", "HEAD", cwd=wt)
        sig = git("log", "-1", "--format=%G?", sha, cwd=wt)
        if sig not in ("G", "U"):
            raise StepFail(f"the commit {sha[:10]} has no good signature ({sig})")
        changed = sorted(git("diff", "--name-only", f"{origin}..{sha}", cwd=wt).split())
        if changed != sorted(files):
            raise StepFail(f"the commit changes other files than planned: {changed}")
        self.st["base"], self.st["commit"] = origin, sha
        skipped = [p for p in slots(wt, cid) if p not in files]
        return (f"Signed commit {sha[:10]} made: token address in {', '.join(files)}."
                + (f" No slot for it, left alone: {', '.join(skipped)}." if skipped else ""))

    def s_push(self):
        sha = self.st["commit"]
        if self.st.get("dryPush"):
            url = git("remote", "get-url", "--push", "origin") or ""
            path = url[len("file://"):] if url.startswith("file://") else url
            if not (path.startswith("/") and os.path.isdir(path)):
                raise StepFail("--dry-push: origin is not a local bare repo; nothing was pushed")
        code, out = run(["git", "-c", "safe.directory=*", "push", "origin", f"{sha}:refs/heads/main"], cwd=S("repoDir"), rel=True, timeout=300)
        git("fetch", "-q", "origin")
        if git("rev-parse", "origin/main") != sha:
            raise StepFail(f"push to private main did not land: {out.strip()[-200:]}")
        git("worktree", "remove", "--force", S("workDir", "/var/lib/kestrel-build/token-ca-work"), ok=True)
        return f"Pushed to private main ({sha[:10]})."

    def s_publishfix(self):
        sbin("kestrel-publish-fix", tries=4)
        return "Fix path: gate passed, site and public copy made."

    def s_rebase(self):
        out = sbin("kestrel-queue-rebased", tries=3)
        last = [l for l in out.strip().splitlines() if l.strip()][-1:] or [""]
        return f"Queue rebased onto the new main. {last[0][:200]}"

    def s_preflight(self):
        out = sbin("kestrel-release-capped", "preflight", tries=2)
        last = [l for l in out.strip().splitlines() if l.strip()][-1:] or [""]
        return f"Preflight: {last[0][:200]}"

    def s_follow(self):
        sha = self.st["commit"]
        if git("rev-parse", "--abbrev-ref", "HEAD") != "main":
            raise StepFail(f"{S('repoDir')} is not on main")
        if git("rev-parse", "main") != sha:
            git("merge", "-q", "--ff-only", sha)
        return None

    def s_public(self):
        """sync-public.py (signed public copy, pushed by the script) only when the public repo is set up: settings
        sync.script and sync.state exist. Else skipped with a note (no public repo yet)."""
        if self.st.get("dryPush"):
            return "Public copy skipped (--dry-push: nothing leaves this machine)."
        sy = S("sync") or {}
        script, state = sy.get("script"), sy.get("state")
        if not script or not state or not os.path.isfile(script) or not os.path.isfile(state):
            return ("Public copy skipped: no public repo is set up yet (settings sync.script and sync.state). "
                    "The owner syncs it by hand once it exists.")
        senv = {k: v for k, v in read_env(sy["envFile"]).items() if k.startswith("SYNC_")} if sy.get("envFile") else {}
        before = (load(state, {}) or {}).get("publicSha")
        if "publicBefore" not in self.st:
            self.st["publicBefore"] = before
            self.save()
        elif before and before != self.st["publicBefore"]:
            self.st["publicSha"] = before  # an earlier attempt pushed, then stopped before it was recorded
            return f"Public copy already made ({before[:10]})."
        code, out = run([sys.executable, "-I", script, state], cwd=S("repoDir"), rel=True, timeout=1800, env=senv)
        after = (load(state, {}) or {}).get("publicSha")
        if code or not after or after == before:
            raise StepFail(f"sync-public.py exited {code}: {out.strip()[-200:]}")
        self.st["publicSha"] = after
        return f"Public copy made and pushed ({after[:10]})."

    def s_apienv(self):
        """<key>=<address> in the API's env file: only that key, a .bak-<ts> copy first, the file never printed; then
        restart that one service and wait for its health route."""
        ae = S("apiEnv")
        if not ae:
            return "API env skipped: the app reads no token key (settings apiEnv is null)."
        addr, p, key = self.st["address"], ae.get("file"), ae.get("key")
        unit, health = ae.get("unit"), ae.get("healthUrl")
        if not p or not unit or not health or not isinstance(key, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]{2,63}", key):
            raise StepFail("settings apiEnv needs file, key, unit and healthUrl")
        for later in ae.get("laterFiles") or []:  # EnvironmentFile= order: a later file would win
            try:
                if any(l.startswith(f"{key}=") for l in open(later).read().splitlines()):
                    raise StepFail(f"{later} also sets {key} and is read after {p}; nothing was changed")
            except OSError:
                pass
        try:
            stt, lines = os.stat(p), open(p).read().splitlines()
        except OSError:
            raise StepFail(f"{p} cannot be read")
        bak = f"{p}.bak-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}"
        shutil.copy2(p, bak)
        os.chmod(bak, stt.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(bak, stt.st_uid, stt.st_gid)
        out, done = [], False
        for l in lines:
            if l.startswith(f"{key}="):
                if not done:
                    out.append(f"{key}={addr}")
                    done = True
                continue
            out.append(l)
        if not done:
            out.append(f"{key}={addr}")
        tmp = p + ".token-ca.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write("\n".join(out) + "\n")
        os.chmod(tmp, stt.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(tmp, stt.st_uid, stt.st_gid)
        os.replace(tmp, p)
        code, o = run([C["systemctl"], "restart", unit], timeout=300)
        if code:
            raise StepFail(f"restart of {unit} failed (exit {code}); the old env file is {bak}")
        import urllib.request
        deadline, last = time.time() + 180 * C["wait_s"], ""
        while True:
            try:
                with urllib.request.urlopen(urllib.request.Request(health, headers={"User-Agent": "kestrel-token-ca/1"}), timeout=15) as r:
                    if r.status == 200:
                        return f"API env: {key} set (backup {os.path.basename(bak)}), {unit} restarted, health answers 200."
                    last = f"HTTP {r.status}"
            except Exception as e:  # noqa: BLE001
                last = str(e)[:100]
            if time.time() > deadline:
                raise StepFail(f"{unit} restarted but its health route does not answer 200 ({last}); the old env file is {bak}")
            time.sleep(5 * C["wait_s"])

    def s_resume(self):
        if self.st.get("wasPaused") is None:
            return None
        if self.st.get("wasPaused"):
            return "The queue stays paused (it was paused before the launch steps)."
        sbin("kestrel-release-resume")
        return "Release queue resumed."

    def s_live(self):
        addr, site = self.st["address"], S("siteUrl")
        if not site:
            return "Live check skipped: no siteUrl in the settings. Open the site and look for the address in the footer."
        import urllib.request
        deadline, last = time.time() + 30 * 60 * C["wait_s"], ""
        while True:
            try:
                req = urllib.request.Request(site, headers={"User-Agent": "kestrel-token-ca/1", "Cache-Control": "no-cache"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    if addr.lower() in r.read(3_000_000).decode("utf-8", "replace").lower():
                        return f"Live site {site} shows {addr}."
                    last = "the page does not show the address yet"
            except Exception as e:  # noqa: BLE001
                last = str(e)[:100]
            if time.time() > deadline:
                raise StepFail(f"the live site does not show the address after 30 minutes ({last})")
            time.sleep(30 * C["wait_s"])

    def s_owner(self):
        """Never automatic: the GitHub About box needs Administration write, and the explorer check is the owner's own
        look. The exact lines go to a file and to the group; nothing is run."""
        addr, cid, f = self.st["address"], self.st["chainId"], self.st.get("facts") or {}
        rpc_url = S("rpcUrl")
        lines = [
            f"# {ticker()} {addr} on {S('chainName', 'Robinhood Chain')} {cid}: left for the owner (NOT run by the bot).",
            "# 1. Look at it on the explorer (contract, holders, creator):",
            explorer(addr),
            "# 2. Read it back from your own Terminal (read-only, no key):",
            f"~/.foundry/bin/cast call {addr} 'symbol()(string)' --rpc-url {rpc_url}",
            f"~/.foundry/bin/cast call {addr} 'totalSupply()(uint256)' --rpc-url {rpc_url}",
            f"#    expected: {S('symbol')}, {f.get('totalSupply')} base units ({f.get('decimals')} decimals)",
            "# 3. GitHub About box of the public repo (needs Administration write), suggested text:",
            f"Kestrel: corporate prepaid cards paid on {S('chainName', 'Robinhood Chain')}. {ticker()}: {addr}",
        ]
        path = os.path.join(C["home"], "owner-commands.txt")
        os.makedirs(C["home"], exist_ok=True)
        with open(path, "w") as fh:
            fh.write("\n".join(lines) + "\n")
        os.chmod(path, 0o644)
        return (f"Left for the owner, NOT run by the bot (saved to {path}): the explorer check and the About box.\n"
                + "\n".join(lines))


def lock():
    os.makedirs(C["home"], exist_ok=True)
    f = open(os.path.join(C["home"], ".lock"), "a+")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit("token-ca: another run holds the lock")
    return f


def need_root(what):
    if os.geteuid() != 0 and not (E("TL_ALLOW_NONROOT") == "1" and not E("SUDO_UID")):
        sys.exit(f"token-ca {what}: root only")


def main(a):
    if a == ["status"]:
        st = load(os.path.join(C["home"], "state.json"), {}) or {}
        print(json.dumps({k: st.get(k) for k in ("address", "chainId", "acceptedAt", "mode", "done", "failed", "finishedAt", "commit",
                                                 "dryPush")}, indent=2))
        return 0
    if a == ["reset"]:
        need_root("reset")
        _l = lock()
        p = os.path.join(C["home"], "state.json")
        if os.path.exists(p):
            os.replace(p, p + f".reset-{int(time.time())}")
        try:
            os.unlink(C["spool"])
        except OSError:
            pass
        print("reset: the old state is archived; the next address sent by a group admin is accepted again")
        return 0
    if a == ["check-settings"]:
        why = settings_problem(settings())
        print(why or "settings OK")
        return 1 if why else 0
    if a[:1] == ["listen"]:
        why = settings_problem(settings())
        if why:
            print(f"token_ca listen: refused: {why}", file=sys.stderr)
            return EX_CONFIG
        try:
            return cmd_listen(once="--once" in a)
        except Exception as e:  # noqa: BLE001 - a crash: exit 1 so systemd restarts the listener
            log(f"listen crashed: {type(e).__name__}: {str(e)[:200]}")
            return 1
    need_settings()
    if a[:1] == ["check"] and len(a) == 2:
        why = chain_checks(a[1])
        print(why or "PASS")
        return 1 if why else 0
    if a[:1] in (["run"], ["resume"]) and a[1:] in ([], ["--dry-push"]):
        need_root(a[0])
        _l = lock()
        dry = a[1:] == ["--dry-push"]
        p = Pipeline()
        if a[0] == "run":
            return p.accept(dry_push=dry)
        if not p.st.get("address"):
            sys.exit("token-ca resume: nothing was accepted")
        if p.st.get("finishedAt"):
            print("already finished")
            return 0
        if dry:
            p.st["dryPush"] = True  # never unset: a dry run stays dry
        return p.steps()
    sys.exit("usage: token_ca.py listen [--once] | check <0x address> | check-settings | run [--dry-push] | "
             "resume [--dry-push] | status | reset")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
