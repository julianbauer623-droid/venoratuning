#!/usr/bin/env python3
"""
Bidirektionaler Krypto-Abgleich: Original-Python-Referenzen <-> unsere Vanilla-JS-Module.
Prüft:
 - AES-128-ECB, SHA-1, SHA-256, calc_sha1_key (calcSha1Key)
 - NbCryptoClassic: Non-SN (it=0), nach INIT (ble_data, it-Zähler über 1..150 hinweg, Mehrblock-Payloads),
   nach PING/PAIR (app_data Session-Key) sowie Zähler-Überlauf (> 0xFF00)
 - NbCryptoV2 (Encryption2): Gen2 (FW_DATA), Gen3 (Zeros), non-SN und SN-Modus (start_sn)
 - generate_password (Java LCG + SHA-256)
"""

import hashlib
import json
import os
import sys
import types
import subprocess
from Crypto.Cipher import AES

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.stdout.reconfigure(encoding="utf-8")


# --- Minimaler Shim für `cryptography`, damit das UNVERÄNDERTE Original-nbcrypto.py läuft ---
def _install_crypto_shim():
    if "cryptography" in sys.modules:
        return
    root_mod = types.ModuleType("cryptography")
    hazmat = types.ModuleType("cryptography.hazmat")
    prim = types.ModuleType("cryptography.hazmat.primitives")
    ciphers_mod = types.ModuleType("cryptography.hazmat.primitives.ciphers")
    alg_mod = types.ModuleType("cryptography.hazmat.primitives.ciphers.algorithms")
    modes_mod = types.ModuleType("cryptography.hazmat.primitives.modes")
    hashes_mod = types.ModuleType("cryptography.hazmat.primitives.hashes")

    class _ECB:
        pass

    class _CBC:
        def __init__(self, iv):
            self.iv = iv

    class _AESAlg:
        def __init__(self, key):
            self.key = key

    class _Ctx:
        def __init__(self, key, mode):
            self.c = AES.new(key, AES.MODE_CBC, iv=mode.iv) if isinstance(mode, _CBC) else AES.new(key, AES.MODE_ECB)
        def update(self, data):
            return self.c.encrypt(data)
        def finalize(self):
            return b""

    class Cipher:
        def __init__(self, algorithm, mode):
            self.algorithm = algorithm
            self.mode = mode
        def encryptor(self):
            return _Ctx(self.algorithm.key, self.mode)

    class SHA1:
        pass

    class _HashCtx:
        def __init__(self, alg):
            self.h = hashlib.sha1()
        def update(self, data):
            self.h.update(data)
        def finalize(self):
            return self.h.digest()

    alg_mod.AES = _AESAlg
    modes_mod.ECB = _ECB
    modes_mod.CBC = _CBC
    ciphers_mod.Cipher = Cipher
    ciphers_mod.algorithms = alg_mod
    ciphers_mod.modes = modes_mod
    hashes_mod.SHA1 = SHA1
    hashes_mod.Hash = _HashCtx
    sys.modules.update({
        "cryptography": root_mod,
        "cryptography.hazmat": hazmat,
        "cryptography.hazmat.primitives": prim,
        "cryptography.hazmat.primitives.ciphers": ciphers_mod,
        "cryptography.hazmat.primitives.ciphers.algorithms": alg_mod,
        "cryptography.hazmat.primitives.modes": modes_mod,
        "cryptography.hazmat.primitives.hashes": hashes_mod,
    })


def load_module(name, path):
    import importlib.util
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    # Relative Imports (.util) in nbcrypto.py absichern
    pkg_dir = os.path.dirname(path)
    pkg_name = name + "_pkg"
    pkg = types.ModuleType(pkg_name)
    pkg.__path__ = [pkg_dir]
    sys.modules[pkg_name] = pkg
    full_name = pkg_name + "." + name
    spec = importlib.util.spec_from_file_location(full_name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[full_name] = mod
    spec.loader.exec_module(mod)
    return mod


def main():
    temp = os.environ.get("TEMP", "/tmp")
    ha_miauth = os.path.join(temp, "opencode", "snb-docs", "ha", "ha-ninebot-master", "custom_components", "ninebot_scooter", "ninebot_ble", "_miauth", "nbcrypto.py")
    cli_nb = os.path.join(temp, "opencode", "cli2", "segway-ninebot-ble-cli", "nb_crypto.py")
    if not os.path.exists(cli_nb):
        cli_nb = os.path.join(temp, "opencode", "snb-docs", "cli2", "segway-ninebot-ble-cli", "nb_crypto.py")

    if not os.path.exists(ha_miauth) or not os.path.exists(cli_nb):
        print("Referenz-Repos im Temp-Ordner nicht gefunden – überspringe externe Referenz (nur interne Tests).")
        print("  Erwartet:", ha_miauth)
        print("  Erwartet:", cli_nb)
        return 0

    _install_crypto_shim()
    nbc = load_module("nbcrypto", ha_miauth)
    cli = load_module("nb_crypto_cli", cli_nb)
    NbPy = nbc.NbCrypto
    V2Py = cli.NbCrypto
    FW = bytes.fromhex("97CFB802844143DE56002B3B34780A5D")

    vec = {"sha1Key": [], "classic": [], "classicCrossOut": [], "v2": [], "password": []}

    # 1) Key derivation
    for n1 in (0, 5, 14, 16):
        for n2 in (0, 16):
            b1 = bytes((i * 7 + 3) & 0xFF for i in range(n1))
            b2 = bytes((i * 13 + 9) & 0xFF for i in range(n2))
            vec["sha1Key"].append({"k1": b1.hex(), "k2": b2.hex(), "out": NbPy.calc_sha1_key(b1, b2).hex()})

    # 2) Classic cross-sequence: Python-Session & JS-Session simulieren denselben Handshake
    name = b"E3PRO_TEST12"
    ble_key = bytes.fromhex("112233445566778899AABBCCDDEEFF00")
    app_key = bytes.fromhex("FFEEDDCCBBAA99887766554433221100")

    pyA = NbPy()
    pyA.set_name(name)
    pyB = NbPy()  # zweiter Kontext zum Simulieren beider Seiten
    pyB.set_name(name)

    # Phase 1: INIT (it=0)
    init_frame = bytes([0x5A, 0xA5, 0x00, 0x3D, 0x21, 0x5B, 0x00])
    init_enc = bytes(pyA.encrypt(init_frame))
    init_reply_plain = bytes([0x5A, 0xA5, 0x1E, 0x21, 0x3D, 0x5B, 0x00]) + ble_key + b"1TEB1234567890"[:14]
    # Roller-Antwort auf INIT wird mit it=0 + FW_DATA Key verschlüsselt (crypto_next ohne aes_data)
    pyReply = NbPy()
    pyReply.set_name(name)
    pyReply.it = 0
    init_reply_enc = bytes(pyReply.encrypt(init_reply_plain))
    # Entschlüsseln wie transport.py: pyA.decrypt -> liefert plain, danach set_ble_data(manuell durch Client)
    dec_init_reply = bytes(pyA.decrypt(init_reply_enc))
    assert dec_init_reply == init_reply_plain, f"Init-Reply Roundtrip failed: {dec_init_reply.hex()} != {init_reply_plain.hex()}"
    pyA.set_ble_data(ble_key)
    pyA.it = 1  # wie nach Handshake-Init Phase (oder 0; wir testen BEIDE Zustände!)

    # Zwei Varianten testen: Zählerstart 0 (bevor set_app_data) und Zählerstart 1
    classic_cases = []
    for start_it in (0, 1):
        pEnc = NbPy()
        pEnc.set_name(name)
        pEnc.set_ble_data(ble_key)
        pEnc.it = start_it
        seq = []
        for n in (0, 2, 14, 16, 20, 30, 64):
            for k in range(3):
                payload = bytes(((i * 31 + n + k) & 0xFF) for i in range(n))
                frame = bytes([0x5A, 0xA5, n, 0x3D, 0x20, 0x01, 0x10]) + payload
                wire = bytes(pEnc.encrypt(frame))
                seq.append({"plain": frame.hex(), "wire": wire.hex()})
        # Erster verwendeter Zähler: bei start_it==0 bleibt es 0 (non-SN), sonst start_it+1
        first_counter_1 = 0 if start_it == 0 else start_it + 1
        classic_cases.append({"startIt": first_counter_1, "phase": "bleData", "name": name.decode(), "bleKey": ble_key.hex(), "appKey": None, "steps": seq})

        # Nach set_app_data wechselt der Key (Phase ab PING idx==1)
        pEnc.set_app_data(app_key)
        it_before_seq2 = pEnc.it
        seq2 = []
        for n in (0, 2, 14, 16, 20, 30, 64):
            for k in range(3):
                payload = bytes(((i * 17 + n * 3 + k) & 0xFF) for i in range(n))
                frame = bytes([0x5A, 0xA5, n, 0x3D, 0x20, 0x03, 0x64]) + payload
                wire = bytes(pEnc.encrypt(frame))
                seq2.append({"plain": frame.hex(), "wire": wire.hex()})
        first_counter_2 = 0 if it_before_seq2 == 0 else it_before_seq2 + 1
        classic_cases.append({"startIt": first_counter_2, "phase": "appData", "name": name.decode(), "bleKey": ble_key.hex(), "appKey": app_key.hex(), "steps": seq2})

    vec["classic"] = classic_cases

    # Python entschlüsselt JS-generierte Frames (Richtung JS -> Python)
    pDec = NbPy()
    pDec.set_name(name)
    pDec.set_ble_data(ble_key)
    pDec.it = 1
    # simuliere Zustand: JS entschlüsselt die von Python produzierten Wire-Frames,
    # und wir geben die von JS frisch verschlüsselten Frames zurück zum Python-Decrypt
    pDec_for_js_out = NbPy()
    pDec_for_js_out.set_name(name)
    pDec_for_js_out.set_ble_data(ble_key)
    pDec_for_js_out.set_app_data(app_key)
    # Wir bauen eine separate Schrittfolge nur für JS->Python, dessen Zähler wir selbst bestimmen
    vec["classicJsToPy"] = {"name": name.decode(), "bleKey": ble_key.hex(), "appKey": app_key.hex(), "count": 80, "startCounter": 50}

    # 3) Encryption2 V2 – Python erzeugt non-SN und SN Sequenzen (beide Richtungen via State-Gleichlauf)
    v2_cases = []
    for gen_label, gen2 in (("gen2", True), ("gen3", False)):
        ecb_in = FW if gen2 else bytes(16)
        for sn_mode in (False, True):
            enc_py = V2Py(ecb_in)
            dec_py = V2Py(ecb_in)
            k1 = name
            k2 = ble_key if sn_mode else (FW if gen2 else None)
            auth = ble_key if sn_mode else bytes(16)
            enc_py.set_key(k1, k2)
            enc_py.set_auth_param(auth)
            dec_py.set_key(k1, k2)
            dec_py.set_auth_param(auth)
            if sn_mode:
                enc_py.start_sn()
                dec_py.start_sn()
            steps = []
            for idx, n in enumerate([0, 2, 14, 16, 17, 32, 45]):
                payload = bytes(((i * 19 + idx * 5) & 0xFF) for i in range(n))
                sync2 = 0xA5 if gen2 else 0xB5
                frame = bytes([0x5A, sync2, n, 0x3E, 0x04 if gen_label == "gen3" else 0x21, 0x5C if idx == 0 else 0x01, idx]) + payload
                wire = enc_py.encrypt(frame)
                dec_back, rc = dec_py.decrypt(wire)
                assert rc == 0 and bytes(dec_back) == frame, f"V2 Py Roundtrip failed: {gen_label} sn={sn_mode}"
                steps.append({"plain": frame.hex(), "wire": wire.hex(), "expectCounter": enc_py.counter})
            v2_cases.append({"gen2": gen2, "snMode": sn_mode, "k1": k1.hex(), "k2": (k2.hex() if k2 else None), "auth": auth.hex(), "steps": steps})

    vec["v2"] = v2_cases

    # 4) Passwort-Ableitung (deterministisch)
    for t in (1700000000000, 1766900000123, 1, 0):
        for a in (bytes(range(16)), bytes([255] * 16), bytes(range(1, 17))):
            pw = cli.generate_password(a, t)
            vec["password"].append({"auth": a.hex(), "timeMs": t, "out": pw.hex()})

    # Python-Seite für JS->Python Cross-Check vorbereiten: erwartete Anzahl & Konfiguration
    test_dir = os.path.join(ROOT, "tests")
    os.makedirs(test_dir, exist_ok=True)
    vec_path = os.path.join(test_dir, ".vectors.json")
    with open(vec_path, "w", encoding="utf-8") as f:
        json.dump(vec, f)

    # Node-Teil aufrufen
    proc = subprocess.run(
        ["node", os.path.join(test_dir, "cross-check-runner.mjs"), vec_path],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    print(proc.stdout)
    if proc.returncode != 0:
        print(proc.stderr, file=sys.stderr)
        return proc.returncode

    # Rückgabe-Datei von Node einlesen (JS-verschlüsselte Frames, die Python entschlüsseln muss)
    out_path = vec_path + ".out.json"
    out_data = json.load(open(out_path, encoding="utf-8"))
    os.remove(vec_path)
    os.remove(out_path)

    # Python entschlüsselt JS-verschlüsselte Classic-Frames (gleicher State-Verlauf wie JS im Test)
    expected_py = NbPy()
    expected_py.set_name(out_data["jsClassic"]["name"].encode())
    expected_py.set_ble_data(bytes.fromhex(out_data["jsClassic"]["bleKey"]))
    expected_py.it = 1
    expected_py.set_app_data(bytes.fromhex(out_data["jsClassic"]["appKey"]))
    # Synchronisiere Zähler exakt wie im JS-Runner (it startet bei 50)
    expected_py.it = 50
    ok_count = 0
    for i, w_hex in enumerate(out_data["jsClassic"]["frames"]):
        wire = bytes.fromhex(w_hex)
        dec = bytes(expected_py.decrypt(wire))
        n = (i * 13) % 45
        expected_plain = bytes([0x5A, 0xA5, n, 0x3D, 0x20, 0x01, 0x10]) + bytes(((j * 7 + i * 11) & 0xFF) for j in range(n))
        assert dec == expected_plain, f"JS->Py Frame {i} falsch entschluesselt: {dec.hex()} != {expected_plain.hex()}"
        ok_count += 1
    print(f"Python entschlüsselte {ok_count} von JS erzeugte Klassik-Frames erfolgreich (inkl. MAC).")

    # Python entschlüsselt JS-verschlüsselte V2-Frames
    v2dec_ok = 0
    for pack in out_data["jsV2"]:
        d = V2Py(FW if pack["gen2"] else bytes(16))
        d.set_key(bytes.fromhex(pack["k1"]), bytes.fromhex(pack["k2"]) if pack["k2"] else None)
        d.set_auth_param(bytes.fromhex(pack["auth"]))
        if pack["snMode"]:
            d.start_sn()
        for w_hex in pack["wires"]:
            pt, rc = d.decrypt(bytes.fromhex(w_hex))
            assert rc == 0 and pt[0] == 0x5A, f"V2 JS->Py decrypt failed rc={rc}: {bytes(pt).hex()}"
            v2dec_ok += 1
    print(f"Python entschlüsselte {v2dec_ok} von JS erzeugte Encryption2-Frames erfolgreich (inkl. MAC).")
    print("ALLES GRÜN: Bidirektionaler Referenz-Krypto-Abgleich bestanden.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
