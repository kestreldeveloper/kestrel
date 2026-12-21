#!/usr/bin/env python3
"""Tests of the launch-day token address bot (app/scripts/token-ca: token_ca.py, sbin/kestrel-token-ca, install.sh,
set-telegram.sh). A fake Bot API (local HTTP server, which also serves the "live site" and an API health route), a
local anvil with chain id 4663 and mock ERC-20 tokens (anvil's unlocked dev account), a throwaway backend git repo
built from this checkout's real files (its own hooks on: public guard and commit-msg), a throwaway signing key and a
stub systemctl. Nothing real is touched: Telegram is never contacted, nothing is installed, nothing leaves the machine.
Ports come from 49600-49699. The chain tests are skipped when anvil, forge, cast or git is missing.
  python3 -I -m unittest discover -s app/scripts/token-ca/test"""
import email.parser, email.policy, http.server, json, os, re, shutil, socket, subprocess, sys, tempfile, threading, time, unittest
import importlib.util, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
TCA = os.path.dirname(HERE)
BACKEND = os.path.dirname(os.path.dirname(os.path.dirname(TCA)))
TL = os.path.join(TCA, "token_ca.py")
WRAP = os.path.join(TCA, "sbin", "kestrel-token-ca")
FOUNDRY = os.path.join(os.path.expanduser("~"), ".foundry", "bin")
if not os.access(os.path.join(FOUNDRY, "anvil"), os.X_OK) and shutil.which("anvil"):
    FOUNDRY = os.path.dirname(shutil.which("anvil"))  # CI installs Foundry on PATH
# a bot-token-shaped value built at run time (never a literal: secret scanners flag token-shaped strings)
TOKEN = str(10 ** 8 + 23456789) + ":" + "T" * 4 + "x" * 31
CHAT = -(10 ** 12) - 1234567890
ADMIN, MEMBER, OTHER_BOT = 111, 222, 333
SYM = "KTEST"
SUPPLY = 10 ** 27
CID = 4663
COPY = ["README.md", "SECURITY.md", ".github/gitleaks.toml", "CHANGELOG.md", ".githooks/pre-commit", ".githooks/commit-msg",
        ".githooks/public-guard.sh", ".githooks/public-guard.public-words", ".githooks/public-guard.denylist",
        ".githooks/public-guard.allowlist", ".githooks/public-guard.exempt"]
# Not part of every copy of this repository. The private word list gets a stand-in, so the public guard still runs; the
# others are simply absent.
OPTIONAL_COPY = {".githooks/public-guard.denylist", ".githooks/public-guard.exempt", ".githooks/commit-msg"}
README_SLOT = ("**Token address:** not set yet. The team sends it with /token on launch day and the token bot "
               "(`app/scripts/token-ca/`) writes it here.")
SECURITY_SLOT = "- Token address: not set yet (the token bot writes it here at launch)."
MOCK_SOL = """// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
contract MockToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    constructor(string memory n, string memory s, uint8 d, uint256 t) { name = n; symbol = s; decimals = d; totalSupply = t; }
}
"""
STUB = '#!/bin/bash\necho "$(basename "$0") $*" >> "$SBX/calls.log"\n'


def load_module():
    spec = importlib.util.spec_from_file_location("token_ca_under_test", TL)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def free_port():
    for p in range(49600, 49700):
        s = socket.socket()
        try:
            s.bind(("127.0.0.1", p))
            return p
        except OSError:
            continue
        finally:
            s.close()
    raise unittest.SkipTest("no free port in 49600-49699")


def sh(cmd, cwd=None, env=None, check=True, inp=None):
    r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, input=inp, timeout=600)
    if check and r.returncode:
        raise AssertionError(f"{cmd} -> {r.returncode}: {r.stdout}{r.stderr}")
    return r.returncode, r.stdout + r.stderr


class Pure(unittest.TestCase):
    """No chain, no network: hashing, checksums, settings and the shell helpers."""

    def test_keccak_vectors(self):
        m = load_module()
        self.assertEqual(m.keccak256(b"").hex(), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470")
        # one-block and two-block padding edges (values from `cast keccak`)
        self.assertEqual(m.keccak256(b"a" * 135).hex(), "34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446")
        self.assertEqual(m.keccak256(b"a" * 136).hex(), "a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e")

    def test_eip55(self):
        m = load_module()
        good = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"  # the EIP-55 example
        self.assertEqual(m.to_checksum(good.lower()), good)
        self.assertEqual(m.normalise(good.lower()), (good, None))
        self.assertEqual(m.normalise("0x" + good[2:].upper()), (good, None))
        self.assertEqual(m.normalise(good), (good, None))
        addr, why = m.normalise(good[:-1] + "D")
        self.assertIsNone(addr)
        self.assertIn("checksum is wrong", why)
        self.assertIn("not a 0x address", m.normalise("0x1234")[1])

    def test_settings_example(self):
        m = load_module()
        ex = json.load(open(os.path.join(TCA, "settings.example.json")))
        self.assertEqual((ex["chainId"], ex["rpcUrl"], ex["symbol"], ex["decimals"], ex["totalSupply"], ex["apiEnv"]),
                         (4663, "https://rpc.mainnet.chain.robinhood.com", None, None, None, None))
        self.assertEqual(ex["explorerAddressUrl"], "https://robinhoodchain.blockscout.com/address/")
        for a in ex["ownAddresses"]:
            self.assertEqual(m.to_checksum(a), a)
        self.assertIn("symbol is not set", m.settings_problem(ex))
        self.assertIsNone(m.settings_problem(dict(ex, symbol="KTEST")))
        self.assertIn("apiEnv", m.settings_problem(dict(ex, symbol="KTEST", apiEnv="x")))

    def test_no_names_in_templates(self):
        """Bot texts say 'the owner' or 'an admin'. The words the repo's public guard bans (its private denylist and
        its public word list, read here at run time so this file never spells them) appear nowhere in this folder."""
        pats = []
        for f in (".githooks/public-guard.denylist", ".githooks/public-guard.public-words"):
            try:
                pats += [l.strip() for l in open(os.path.join(BACKEND, f)) if l.strip() and not l.lstrip().startswith("#")]
            except OSError:
                pass  # the public copy has no private denylist
        if not pats:
            self.skipTest("no guard word lists in this checkout")
        for root, dirs, files in os.walk(TCA):
            dirs[:] = [x for x in dirs if x != "__pycache__"]
            for f in files:
                path = os.path.join(root, f)
                with open(path, errors="replace") as fh:
                    text = fh.read()
                for p in pats:
                    try:
                        hit = re.search(p, text, re.I)
                    except re.error:
                        hit = p.lower() in text.lower()
                    self.assertFalse(hit, (os.path.relpath(path, TCA), "a guard word"))

    def test_set_telegram_and_install_tree(self):
        with tempfile.TemporaryDirectory() as root:
            env = dict(os.environ, TL_ROOT=root, TG_TOKEN="12345:short", TG_CHAT=str(CHAT))
            code, out = sh(["bash", os.path.join(TCA, "set-telegram.sh")], env=env, check=False)
            self.assertNotEqual(code, 0, out)
            self.assertFalse(os.path.exists(f"{root}/etc/kestrel/telegram.env"))
            env["TG_TOKEN"] = TOKEN
            code, out = sh(["bash", os.path.join(TCA, "set-telegram.sh")], env=env)
            self.assertNotIn(TOKEN.split(":")[1], out)
            self.assertEqual(oct(os.stat(f"{root}/etc/kestrel/telegram.env").st_mode & 0o777), "0o600")
            code, out = sh(["bash", os.path.join(TCA, "install.sh")], env=env)
            self.assertNotIn(TOKEN.split(":")[1], out)
            self.assertIn("settings incomplete", out)  # symbol null in the example
            for f in ("usr/local/lib/kestrel/token_ca.py", "usr/local/sbin/kestrel-token-ca", "etc/kestrel/token-ca.json",
                      "etc/systemd/system/kestrel-token-listen.service", "etc/systemd/system/kestrel-token-ca.path",
                      "etc/systemd/system/kestrel-token-ca.service"):
                self.assertTrue(os.path.exists(f"{root}/{f}"), f)
            cred = open(f"{root}/etc/kestrel/token-listen.env").read().splitlines()
            self.assertEqual([l.split("=")[0] for l in cred], ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"])
            code, out = sh(["bash", os.path.join(TCA, "install.sh"), "--enable"], env=dict(env, SYSTEMCTL="true"), check=False)
            self.assertNotEqual(code, 0, out)  # refused while the settings are incomplete
            # a second consumer of the same token is refused
            open(f"{root}/etc/systemd/system/other-bot.service", "w").write("EnvironmentFile=/etc/kestrel/telegram.env\n")
            code, out = sh(["bash", os.path.join(TCA, "install.sh")], env=env, check=False)
            self.assertNotEqual(code, 0)
            self.assertIn("one getUpdates consumer", out)


class BotAPI(http.server.BaseHTTPRequestHandler):
    """The Bot API calls the code makes, GET /health (the API) and GET / (the live site: the repo's README)."""
    state = None

    def log_message(self, *a):
        pass

    def reply(self, obj, ctype="application/json", code=200):
        b = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        st = BotAPI.state
        if self.path.startswith("/health"):
            return self.reply({"ok": st["health"] == 200}, code=st["health"])
        if self.path == f"/bot{TOKEN}/getMe":  # a call without fields is a GET
            return self.reply({"ok": True, "result": {"username": "kestrel_test_bot"}})
        self.reply(b"<html><body>site</body></html>", "text/html")

    def do_POST(self):
        st = BotAPI.state
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(
            b"Content-Type: " + self.headers.get("Content-Type", "").encode() + b"\r\n\r\n" + body)
        fields = {p.get_param("name", header="content-disposition"): p.get_content() for p in msg.iter_parts()} if msg.is_multipart() else {}
        parts = self.path.split("/")
        if len(parts) < 3 or parts[1] != f"bot{TOKEN}":
            return self.reply({"ok": False, "description": "Unauthorized"}, code=401)
        method = parts[2]
        if method == "getUpdates":
            off = int(fields.get("offset", 0) or 0)
            return self.reply({"ok": True, "result": [u for u in st["updates"] if u["update_id"] >= off]})
        if method == "getChatAdministrators":
            if str(fields.get("chat_id")) != str(CHAT):
                return self.reply({"ok": False, "description": "chat not found"})
            return self.reply({"ok": True, "result": [{"status": "creator", "user": {"id": ADMIN, "is_bot": False}},
                                                      {"status": "administrator", "user": {"id": OTHER_BOT, "is_bot": True}}]})
        if method == "sendMessage":
            res = {"message_id": 1000 + len(st["sent"]), "chat": {"id": CHAT, "type": "supergroup"}}
            rp = json.loads(fields.get("reply_parameters") or "null")
            if rp:  # as Telegram: a reply returns the original message (the pipeline's re-read, L-6)
                orig = next((u["message"] for u in st["updates"] if u["message"].get("message_id") == rp["message_id"]), None)
                if orig is None and not rp.get("allow_sending_without_reply"):
                    return self.reply({"ok": False, "description": "Bad Request: message to be replied not found"}, code=400)
                if orig is not None:
                    res["reply_to_message"] = orig
            st["sent"].append(fields)
            return self.reply({"ok": True, "result": res})
        if method in ("getMe", "setMyCommands"):
            return self.reply({"ok": True, "result": {"username": "kestrel_test_bot"} if method == "getMe" else True})
        return self.reply({"ok": False, "description": "unknown method"})


TOOLS = all(os.access(p, os.X_OK) for p in (f"{FOUNDRY}/anvil", f"{FOUNDRY}/forge", f"{FOUNDRY}/cast")) and shutil.which("git")


@unittest.skipUnless(TOOLS, "needs anvil, forge, cast and git")
class TokenCA(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="kca-")
        cls.port = free_port()
        cls.anvil = subprocess.Popen([f"{FOUNDRY}/anvil", "--port", str(cls.port), "--silent", "--chain-id", str(CID)],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.rpc_url = f"http://127.0.0.1:{cls.port}"
        for _ in range(240):
            try:
                cls.rpc("eth_chainId", [])
                break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        else:
            cls.tearDownClass()
            raise unittest.SkipTest("anvil did not start")
        proj = os.path.join(cls.tmp, "mock")
        os.makedirs(f"{proj}/src")
        open(f"{proj}/src/MockToken.sol", "w").write(MOCK_SOL)
        sh([f"{FOUNDRY}/forge", "build", "--root", proj, "--contracts", "src", "-o", f"{proj}/out", "--offline"])
        cls.code = json.load(open(f"{proj}/out/MockToken.sol/MockToken.json"))["bytecode"]["object"]
        cls.sender = cls.rpc("eth_accounts", [])[0]
        cls.tok = {k: cls.deploy(*v) for k, v in {
            "good": ("Test", SYM, 18, SUPPLY), "sym": ("Test", "OTHER", 18, SUPPLY), "dec5": ("Test", SYM, 5, SUPPLY),
            "zero": ("Test", SYM, 18, 0), "own": ("Test", SYM, 18, SUPPLY)}.items()}
        BotAPI.state = {"updates": [], "sent": [], "health": 200}
        hp = free_port()
        cls.http = http.server.ThreadingHTTPServer(("127.0.0.1", hp), BotAPI)
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        cls.api = f"http://127.0.0.1:{hp}"
        cls.m = load_module()

    @classmethod
    def tearDownClass(cls):
        cls.anvil.kill()
        cls.anvil.wait()
        if hasattr(cls, "http"):
            cls.http.shutdown()
            cls.http.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def rpc(cls, method, params):
        req = urllib.request.Request(cls.rpc_url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                     headers={"Content-Type": "application/json"})
        d = json.load(urllib.request.urlopen(req, timeout=60))
        if "error" in d:
            raise RuntimeError(d["error"])
        return d["result"]

    @classmethod
    def deploy(cls, name, sym, dec, supply):
        args = sh([f"{FOUNDRY}/cast", "abi-encode", "f(string,string,uint8,uint256)", name, sym, str(dec), str(supply)])[1].strip()
        h = cls.rpc("eth_sendTransaction", [{"from": cls.sender, "data": "0x" + cls.code.removeprefix("0x") + args[2:], "gas": hex(3_000_000)}])
        for _ in range(100):
            r = cls.rpc("eth_getTransactionReceipt", [h])
            if r:
                assert r["status"] == "0x1", r
                return r["contractAddress"]  # lower case from anvil: the bot checksums it
            time.sleep(0.1)
        raise AssertionError("no receipt")

    # ------------------------------------------------------------------ per test sandbox
    def setUp(self):
        self.d = d = tempfile.mkdtemp(prefix="sbx-", dir=self.tmp)
        self.repo, self.origin, self.tlhome = f"{d}/backend", f"{d}/origin.git", f"{d}/tl"
        self.spool = f"{d}/bot/spool/request.json"
        os.makedirs(f"{d}/sbin")
        key = f"{d}/key"
        sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "tl-test", "-f", key])
        open(f"{d}/allowed_signers", "w").write("tl@test.invalid " + open(key + ".pub").read())
        sh(["git", "init", "-q", "--bare", "-b", "main", self.origin])
        sh(["git", "init", "-q", "-b", "main", self.repo])
        for f in COPY:
            os.makedirs(os.path.dirname(f"{self.repo}/{f}") or self.repo, exist_ok=True)
            if f in OPTIONAL_COPY and not os.path.exists(f"{BACKEND}/{f}"):
                if f.endswith("denylist"):
                    open(f"{self.repo}/{f}", "w").write("sandboxtest" "word\n")
                continue
            shutil.copy2(f"{BACKEND}/{f}", f"{self.repo}/{f}")
        for k, v in {"user.name": "tlauthor", "user.email": "tl@test.invalid", "gpg.format": "ssh", "user.signingkey": key,
                     "gpg.ssh.allowedSignersFile": f"{d}/allowed_signers", "commit.gpgsign": "false", "core.hooksPath": ".githooks"}.items():
            sh(["git", "-C", self.repo, "config", k, v])
        self.commit_all("base")
        sh(["git", "-C", self.repo, "remote", "add", "origin", self.origin])
        sh(["git", "-C", self.repo, "push", "-q", "origin", "main"])
        sh(["git", "-C", self.repo, "fetch", "-q", "origin"])
        open(f"{d}/stub-systemctl", "w").write(STUB)
        os.chmod(f"{d}/stub-systemctl", 0o755)
        self.settings = {"chainId": CID, "chainName": "Robinhood Chain", "rpcUrl": self.rpc_url, "symbol": SYM, "decimals": None,
                         "totalSupply": None, "explorerAddressUrl": "https://robinhoodchain.blockscout.com/address/",
                         "ownAddresses": [self.m.to_checksum(self.tok["own"])], "repoDir": self.repo,
                         "releaseUser": os.environ.get("USER", "nobody"), "releaseHomeDir": f"{d}/home",
                         "allowFile": f"{d}/ALLOW_REAL_RELEASE", "signingKey": None, "workDir": f"{d}/work", "siteUrl": None,
                         "sync": {"script": None, "state": None, "envFile": None}, "apiEnv": None}
        self.write_settings()
        self.secrets = f"{d}/token-listen.env"
        open(self.secrets, "w").write(f"TELEGRAM_BOT_TOKEN={TOKEN}\nTELEGRAM_CHAT_ID={CHAT}\n")
        os.makedirs(f"{d}/lib")
        shutil.copy(TL, f"{d}/lib/token_ca.py")
        self.env = {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", d), "SBX": d, "TL_SETTINGS": f"{d}/settings.json",
                    "TL_HOME": self.tlhome, "TL_SPOOL": self.spool, "TL_LISTEN_STATE": f"{d}/bot/listen.json", "TL_SBIN": f"{d}/sbin",
                    "TG_API": self.api, "SECRETS_ENV": self.secrets, "TL_WAIT_SCALE": "0.01", "TL_LISTEN_ENV": self.secrets,
                    "TL_ALLOW_NONROOT": "1", "KESTREL_TOKEN_CA_LIB": f"{d}/lib", "TL_SYSTEMCTL": f"{d}/stub-systemctl"}
        BotAPI.state.update({"updates": [], "sent": [], "health": 200})
        self.uid = 0

    def commit_all(self, msg):
        sh(["git", "-C", self.repo, "add", "-A"])
        sh(["git", "-C", self.repo, "commit", "-q", "-m", msg])

    def write_settings(self):
        open(f"{self.d}/settings.json", "w").write(json.dumps(self.settings, indent=2) + "\n")

    def msg(self, text, sender=ADMIN, chat=CHAT, is_bot=False, **extra):
        self.uid += 1
        m = {"message_id": 500 + self.uid, "date": int(time.time()), "chat": {"id": chat, "type": "supergroup"},
             "from": {"id": sender, "is_bot": is_bot, "first_name": "x"}, "text": text}
        m.update(extra)
        BotAPI.state["updates"].append({"update_id": 9000 + self.uid, "message": m})

    def listen(self, expect=0):
        BotAPI.state["sent"].clear()
        code, out = sh([sys.executable, "-I", TL, "listen", "--once"], env=self.env, check=False)
        self.assertEqual(code, expect, out)
        return [s["text"] for s in BotAPI.state["sent"]], out

    def wrapper(self, cmd):
        BotAPI.state["sent"].clear()
        code, out = sh([WRAP, cmd, "--dry-push"] if cmd in ("run", "resume") else [WRAP, cmd], env=self.env, check=False)
        return code, out, [s["text"] for s in BotAPI.state["sent"]]

    def g(self, *a, cwd=None):
        return sh(["git", "-C", cwd or self.repo, *a])[1].strip()

    def state(self):
        return json.load(open(f"{self.tlhome}/state.json"))

    def refused(self, text, want):
        self.msg(text)
        sent, out = self.listen()
        self.assertEqual(len(sent), 1, (text, out))
        self.assertIn(want, sent[0], text)
        self.assertFalse(os.path.exists(self.spool), text)

    def spool_good(self):
        self.msg(f"/token {self.tok['good']}")
        sent, out = self.listen()
        self.assertTrue(os.path.exists(self.spool), out + "\n".join(sent))
        self.assertIn("Checks passed", sent[0])
        return self.m.to_checksum(self.tok["good"])

    # ------------------------------------------------------------------ the listener
    def test_chain_checks_refuse_with_a_reason(self):
        self.refused(f"/token {self.tok['sym']}", "its symbol is 'OTHER', not 'KTEST'")
        self.refused(f"/token {self.tok['dec5']}", "its decimals are 5, outside 6 to 18")
        self.refused(f"/token {self.tok['zero']}", "its total supply is 0")
        self.refused(f"/token {self.tok['own']}", "one of Kestrel's own addresses")
        self.refused("/token 0x" + "12" * 20, "no contract")
        cs = self.m.to_checksum(self.tok["good"])
        flipped = cs[:2] + "".join(c.swapcase() if c.isalpha() else c for c in cs[2:6]) + cs[6:]
        if flipped != cs and flipped[2:] not in (cs[2:].lower(), cs[2:].upper()):
            self.refused(f"/token {flipped}", "checksum is wrong")
        self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"))

    def test_who_counts(self):
        """A member's /token gets a refusal reply; a member's bare address, a bot, another chat and a DM are ignored."""
        a = self.tok["good"]
        self.msg(f"/token {a}", sender=MEMBER)
        sent, _ = self.listen()
        self.assertEqual(len(sent), 1)
        self.assertIn("only admins of this group", sent[0])
        self.msg(a, sender=MEMBER)
        self.msg(f"/token {a}", sender=OTHER_BOT, is_bot=True)
        self.msg(f"/token {a}", chat=-100555)
        self.msg("hello 0x and nothing else")
        sent, _ = self.listen()
        self.assertEqual(sent, [])
        self.assertFalse(os.path.exists(self.spool))
        self.msg(f"/token {a}", sender=1087968824, sender_chat={"id": CHAT})  # an admin posting as the group
        sent, _ = self.listen()
        self.assertTrue(os.path.exists(self.spool), sent)

    def test_team_commands(self):
        self.msg("/help")
        self.msg("/status@kestrel_test_bot")
        self.msg("/status@someone_else_bot")
        sent, _ = self.listen()
        self.assertEqual(len(sent), 2)
        self.assertIn("/token", sent[0])
        self.assertIn("No release schedule is readable", sent[1])

    def test_symbol_unset_refuses_to_start(self):
        self.settings["symbol"] = None
        self.write_settings()
        self.msg(f"/token {self.tok['good']}")
        self.assertEqual(self.listen(expect=78)[0], [])
        self.assertEqual(self.wrapper("run")[0], 1)

    # ------------------------------------------------------------------ the pipeline
    def test_pipeline_runs_once_with_checksummed_address(self):
        addr = self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        st = self.state()
        self.assertEqual(st["address"], addr)
        self.assertIn("owner", st["done"])
        head = self.g("rev-parse", "main", cwd=self.origin)
        files = sorted(self.g("diff", "--name-only", "HEAD~1", head, cwd=self.origin).split())
        self.assertEqual(files, [".github/gitleaks.toml", "CHANGELOG.md"])  # no record, README or SECURITY slot yet
        self.assertEqual(self.g("log", "-1", "--format=%G?", head), "G")
        for f in files:
            text = self.g("show", f"{head}:{f}", cwd=self.origin)
            self.assertIn(addr, text)
            self.assertNotIn(addr.lower(), text.replace(addr, "").lower())
        joined = "\n".join(posts)
        self.assertIn("No slot for it, left alone", joined)
        self.assertIn("API env skipped", joined)
        self.assertIn("NOT run by the bot", joined)
        self.assertTrue(os.path.exists(f"{self.tlhome}/owner-commands.txt"))
        self.assertNotIn(TOKEN.split(":")[1], out + joined)
        # replay: refused by the listener and by the pipeline
        self.msg(f"/token {self.tok['good']}")
        sent, _ = self.listen()
        self.assertIn("already accepted", sent[0])
        open(self.spool, "w").write(json.dumps({"address": addr, "chat_id": str(CHAT), "from_id": ADMIN, "message_id": 1}))
        self.assertEqual(self.wrapper("run")[0], 1)
        self.assertEqual(self.g("rev-parse", "main", cwd=self.origin), head)

    def test_slots_filled_when_present(self):
        open(f"{self.repo}/README.md", "a").write("\n" + README_SLOT + "\n")
        open(f"{self.repo}/SECURITY.md", "a").write("\n" + SECURITY_SLOT + "\n")
        os.makedirs(f"{self.repo}/app/deployments")
        open(f"{self.repo}/app/deployments/{CID}.json", "w").write(json.dumps({"chainId": CID, "contracts": {}}, indent=2) + "\n")
        self.commit_all("slots")
        sh(["git", "-C", self.repo, "push", "-q", "origin", "main"])
        addr = self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        head = self.g("rev-parse", "main", cwd=self.origin)
        files = sorted(self.g("diff", "--name-only", "HEAD~1", head, cwd=self.origin).split())
        self.assertEqual(files, sorted([".github/gitleaks.toml", "CHANGELOG.md", "README.md", "SECURITY.md", f"app/deployments/{CID}.json"]))
        rec = json.loads(self.g("show", f"{head}:app/deployments/{CID}.json", cwd=self.origin))
        self.assertEqual(rec["token"], addr)
        self.assertIn(f"[`{addr}`](https://robinhoodchain.blockscout.com/address/{addr})", self.g("show", f"{head}:README.md", cwd=self.origin))

    def test_tampered_spool_does_nothing(self):
        os.makedirs(os.path.dirname(self.spool), exist_ok=True)
        open(self.spool, "w").write(json.dumps({"address": self.tok["good"], "chat_id": str(CHAT), "from_id": MEMBER, "message_id": 1}))
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 1)
        self.assertIn("not an admin", "\n".join(posts))
        self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"))
        open(self.spool, "w").write(json.dumps({"address": self.tok["sym"], "chat_id": str(CHAT), "from_id": ADMIN, "message_id": 1}))
        self.assertEqual(self.wrapper("run")[0], 1)
        self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"))

    def forged(self, **req):
        os.makedirs(os.path.dirname(self.spool), exist_ok=True)
        open(self.spool, "w").write(json.dumps(dict({"address": self.tok["good"], "chat_id": str(CHAT), "from_id": ADMIN}, **req)))
        return self.wrapper("run")

    def test_forged_sender_in_spool_is_refused(self):
        """L-6: a compromised listener user writes the spool. It names a real admin as from_id, but the message it points
        at was sent by a member, names another address, or does not exist. The pipeline reads the message again from
        Telegram and refuses each one; nothing is committed."""
        head = self.g("rev-parse", "main", cwd=self.origin)
        self.msg(self.tok["good"], sender=MEMBER)  # a member's bare address: the listener ignores it, the message exists
        cases = [
            ({"message_id": 500 + self.uid}, "sender does not match"),
            ({"message_id": 99999}, "could not be read again"),
        ]
        self.msg(f"/token {self.tok['dec5']}")  # an admin's real /token for another address
        cases.append(({"message_id": 500 + self.uid}, "address does not match"))
        self.msg(f"/token {self.tok['good']}", date=int(time.time()) - 2 * 3600)  # an admin's old message
        cases.append(({"message_id": 500 + self.uid}, "too old"))
        for req, want in cases:
            code, out, posts = self.forged(**req)
            self.assertEqual(code, 1, (req, out, posts))
            self.assertIn(want, "\n".join(posts) + out, req)
            self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"), req)
        self.assertEqual(self.g("rev-parse", "main", cwd=self.origin), head)
        # control: the same spool pointing at the admin's own live message is accepted
        self.msg(f"/token {self.tok['good']}")
        code, out, posts = self.forged(message_id=500 + self.uid)
        self.assertEqual(code, 0, out + "\n".join(posts))
        self.assertEqual(self.state()["address"], self.m.to_checksum(self.tok["good"]))

    def test_failed_step_then_resume(self):
        env_file = f"{self.d}/api.env"
        open(env_file, "w").write("PORT=8080\nSECRET_SAMPLE=do-not-print-me\n")
        self.settings["apiEnv"] = {"file": env_file, "key": "LAUNCH_TOKEN_ADDRESS", "laterFiles": [], "unit": "kestrel-api.service",
                                   "healthUrl": self.api + "/health"}
        self.write_settings()
        addr = self.spool_good()
        BotAPI.state["health"] = 500
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 1)
        self.assertIn("'apienv' FAILED", "\n".join(posts))
        head = self.g("rev-parse", "main", cwd=self.origin)
        BotAPI.state["health"] = 200
        code, out, posts = self.wrapper("resume")
        self.assertEqual(code, 0, out + "\n".join(posts))
        self.assertEqual(self.g("rev-parse", "main", cwd=self.origin), head)  # the commit was not made twice
        self.assertIn(f"LAUNCH_TOKEN_ADDRESS={addr}", open(env_file).read())
        self.assertNotIn("do-not-print-me", out + "\n".join(posts))
        code, out, _ = self.wrapper("reset")
        self.assertEqual(code, 0, out)
        self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"))


if __name__ == "__main__":
    unittest.main()
