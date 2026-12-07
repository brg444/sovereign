package contractstest

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"math/big"
	"testing"
	"time"

	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	scriptlib "github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

const (
	testVoidAfter      int64 = 86_400
	testFallbackDelay  int64 = 22_016
	testFinalExitDelay int64 = 108_032
	testExitDelay      int64 = 2_048
	testDust           int64 = 330
)

type recordedDia struct {
	expiry       int64
	rawPrice     string
	cents        int64
	sampleTime   int64
	nonce        string
	intentExpiry int64
	diaKey       int64
	sigHex       string
}

// Real Lasernet BTC/USD OracleUpdate prints signed by both pinned DIA keys
// (diaKey=0 primary 0x6f8b0911..., diaKey=1 secondary 0x10e34723...).
var (
	recordedDiaPrimary = recordedDia{
		expiry:       1796310900,
		rawPrice:     "52950249541040475209728",
		cents:        5295025,
		sampleTime:   1796310958,
		nonce:        "1795165907483585562",
		intentExpiry: 1796314558,
		diaKey:       0,
		sigHex:       "ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020",
	}
	recordedDia1 = recordedDia{
		expiry:       1795593000,
		rawPrice:     "58728258984125017358336",
		cents:        5872826,
		sampleTime:   1795593002,
		nonce:        "1793790301274586439",
		intentExpiry: 1795596602,
		diaKey:       1,
		sigHex:       "7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280",
	}
	recordedDia2 = recordedDia{
		expiry:       1795593300,
		rawPrice:     "58625783362453267021824",
		cents:        5862578,
		sampleTime:   1795593302,
		nonce:        "1793790301274586451",
		intentExpiry: 1795596902,
		diaKey:       1,
		sigHex:       "20ff8e96d370f05b83595e832a8825505ccdaa12633f2ef12186cc851ed0af0d1b4a3b1cd5a066df39fe5c244748997f06c367ee9b60ed2bc7378590eaf07af4",
	}
)

func leUint64(n uint64) []byte {
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], n)
	return b[:]
}

func mustBigInt(s string) *big.Int {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		panic(s)
	}
	return v
}

func mustDecodeHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func fixDigest(expiry, cents, sampleTime int64) []byte {
	h := sha256.New()
	h.Write([]byte("BTCUSD-FIX"))
	h.Write([]byte("fix"))
	h.Write(leUint64(uint64(expiry)))
	h.Write(leUint64(uint64(cents)))
	h.Write(leUint64(uint64(sampleTime)))
	return h.Sum(nil)
}

func defaultVtxoPkScript(owner, server *btcec.PublicKey, exitSec int64) []byte {
	vtxo := scriptlib.NewDefaultVtxoScript(owner, server, arklib.RelativeLocktime{
		Type:  arklib.LocktimeTypeSecond,
		Value: uint32(exitSec),
	})
	tapKey, _, err := vtxo.TapTree()
	if err != nil {
		panic(err)
	}
	return p2trScript(schnorr.SerializePubKey(tapKey))
}

func optionVaultArgs(
	kind int64,
	writerPk, holderPk, oraclePk, backupPk *btcec.PublicKey,
	writerScript, holderScript []byte,
	strike, limit, collateral, premium, expiry int64,
) map[string][]byte {
	return map[string][]byte{
		"kind":                 int64Bytes(kind),
		"writerPk":             schnorr.SerializePubKey(writerPk),
		"holderPk":             schnorr.SerializePubKey(holderPk),
		"writerScript.program": writerScript[2:],
		"writerScript.version": int64Bytes(1),
		"holderScript.program": holderScript[2:],
		"holderScript.version": int64Bytes(1),
		"strike":               int64Bytes(strike),
		"limit":                int64Bytes(limit),
		"collateral":           int64Bytes(collateral),
		"premium":              int64Bytes(premium),
		"expiry":               int64Bytes(expiry),
		"oraclePk":             schnorr.SerializePubKey(oraclePk),
		"backupPk":             schnorr.SerializePubKey(backupPk),
		"voidAfter":            int64Bytes(testVoidAfter),
		"fallbackDelay":        int64Bytes(exitSequence(testFallbackDelay)),
		"finalExitDelay":       int64Bytes(exitSequence(testFinalExitDelay)),
	}
}

func optionIntentArgs(
	userPk *btcec.PublicKey,
	userScript, solverScript, optionScript []byte,
	side, collateral, premium, deadline int64,
) map[string][]byte {
	return map[string][]byte{
		"userPk":               schnorr.SerializePubKey(userPk),
		"userScript.program":   userScript[2:],
		"userScript.version":   int64Bytes(1),
		"solverScript.program": solverScript[2:],
		"solverScript.version": int64Bytes(1),
		"optionScript.program": optionScript[2:],
		"optionScript.version": int64Bytes(1),
		"side":                 int64Bytes(side),
		"collateral":           int64Bytes(collateral),
		"premium":              int64Bytes(premium),
		"deadline":             int64Bytes(deadline),
		"exit":                 int64Bytes(exitSequence(testExitDelay)),
	}
}

func poolArgs(
	kind, strike, limit, collateral, expiry int64,
	oraclePk, pulseKey *btcec.PublicKey,
	ctrlTxid, longTxid, shortTxid [32]byte,
) map[string][]byte {
	return map[string][]byte{
		"kind":              int64Bytes(kind),
		"strike":            int64Bytes(strike),
		"limit":             int64Bytes(limit),
		"collateral":        int64Bytes(collateral),
		"expiry":            int64Bytes(expiry),
		"oraclePk":          schnorr.SerializePubKey(oraclePk),
		"pulseKey":          schnorr.SerializePubKey(pulseKey),
		"ctrlId.txid":       ctrlTxid[:],
		"ctrlId.gidx":       int64Bytes(0),
		"longId.txid":       longTxid[:],
		"longId.gidx":       int64Bytes(0),
		"shortId.txid":      shortTxid[:],
		"shortId.gidx":      int64Bytes(0),
		"operatorExitDelay": int64Bytes(exitSequence(testExitDelay)),
	}
}

func makeExtTxOut(t *testing.T, groups []asset.AssetGroup, state []byte) *wire.TxOut {
	t.Helper()
	var packets []extension.Packet
	if len(groups) > 0 {
		pkt, err := asset.NewPacket(groups)
		if err != nil {
			t.Fatalf("asset packet: %v", err)
		}
		packets = append(packets, pkt)
	}
	if state != nil {
		packets = append(packets, extension.UnknownPacket{PacketType: 32, Data: state})
	}
	ext, err := extension.NewExtensionFromPackets(packets...)
	if err != nil {
		t.Fatalf("new extension: %v", err)
	}
	txOut, err := ext.TxOut()
	if err != nil {
		t.Fatalf("ext txout: %v", err)
	}
	return txOut
}

func makeGroup(t *testing.T, txid [32]byte, inputs []asset.AssetInput, outputs []asset.AssetOutput) asset.AssetGroup {
	t.Helper()
	var h chainhash.Hash
	copy(h[:], txid[:])
	aid := &asset.AssetId{Txid: h, Index: 0}
	grp, err := asset.NewAssetGroup(aid, nil, inputs, outputs, nil)
	if err != nil {
		t.Fatalf("asset group: %v", err)
	}
	return *grp
}

func assetIn(t *testing.T, vin uint16, amt uint64) asset.AssetInput {
	t.Helper()
	in, err := asset.NewAssetInput(vin, amt)
	if err != nil {
		t.Fatalf("asset input: %v", err)
	}
	return *in
}

func assetOut(t *testing.T, vout uint16, amt uint64) asset.AssetOutput {
	t.Helper()
	out, err := asset.NewAssetOutput(vout, amt)
	if err != nil {
		t.Fatalf("asset output: %v", err)
	}
	return *out
}

func TestOptionVaultSettleAllKindsWithRealDIA(t *testing.T) {
	writer := privKeyFromByte(11)
	holder := privKeyFromByte(12)
	backup := privKeyFromByte(13)
	server := privKeyFromByte(14)
	emulator := privKeyFromByte(15)
	oracle := privKeyFromByte(16)
	stranger := privKeyFromByte(17)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	writerScript := defaultVtxoPkScript(writer.PubKey(), server.PubKey(), testExitDelay)
	holderScript := p2trScript(xOnlyPub(holder))
	art := loadArtifact(t, "option_vault.artifact.json")

	d1 := recordedDia1 // $58,728.26 (5872826 cents)
	p1 := mustBigInt(d1.rawPrice)
	sig1 := mustDecodeHex(d1.sigHex)

	runSettle := func(
		vault compiledContract,
		locked int64,
		outs []*wire.TxOut,
		d recordedDia,
		price *big.Int,
		diaSig []byte,
		oracleSigner *btcec.PrivateKey,
		signExpiry int64,
		extraInput bool,
	) error {
		op0 := dummyOutPoint(1, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
		prevOutputs := map[wire.OutPoint]*wire.TxOut{
			op0: {Value: locked, PkScript: vault.pkScript},
		}
		if extraInput {
			op1 := dummyOutPoint(2, 0)
			tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			prevOutputs[op1] = &wire.TxOut{Value: 1_000, PkScript: writerScript}
		}
		for _, o := range outs {
			tx.AddTxOut(o)
		}
		prev := &mockPrevOuts{outputs: prevOutputs}

		digest := fixDigest(signExpiry, d.cents, d.sampleTime)
		oracleSig, err := schnorr.Sign(oracleSigner, digest)
		if err != nil {
			t.Fatalf("sign oracle: %v", err)
		}
		witness := wire.TxWitness{
			oracleSig.Serialize(),
			diaSig,
			int64Bytes(d.diaKey),
			int64Bytes(d.intentExpiry),
			scriptNumBytes(mustBigInt(d.nonce)),
			int64Bytes(d.sampleTime),
			scriptNumBytes(price),
		}
		return execArkadeLeaf(t, vault, "settle", "settle", emulator.PubKey(), tx, 0, prev, witness)
	}

	// Kind 0: Covered Call / Bitcoin Discount Certificate (1 BTC = 100,000,000 sats)
	const oneBtc int64 = 100_000_000
	const callPrem int64 = 1_500_000

	// 0a. OTM (strike $65,000 > $58,728.26): writer keeps 100% (verify V3 + frozen V2 + frozen V1 parity)
	ccOtm := compileArtifact(t, art, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 0, oneBtc, callPrem, d1.expiry), keys)
	const wantTsVaultV3PkScript = "5120fcf038d91ede426d63c1c044df4eea7fa9807b3c1a6d01217371772a89118fd9"
	if got := hex.EncodeToString(ccOtm.pkScript); got != wantTsVaultV3PkScript {
		t.Fatalf("Go/TS OptionVault V3 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsVaultV3PkScript)
	}
	artV2Parity := loadArtifact(t, "legacy/option_vault_v2.artifact.json")
	ccOtmV2 := compileArtifact(t, artV2Parity, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 0, oneBtc, callPrem, d1.expiry), keys)
	const wantTsVaultV2PkScript = "5120865f6d0b1a822266afb35a1d091f14d0235dbb2117e603330d2c1280930165e5"
	if got := hex.EncodeToString(ccOtmV2.pkScript); got != wantTsVaultV2PkScript {
		t.Fatalf("Go/TS OptionVault V2 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsVaultV2PkScript)
	}
	artV1Parity := loadArtifact(t, "legacy/option_vault_v1.artifact.json")
	ccOtmV1 := compileArtifact(t, artV1Parity, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 0, oneBtc, callPrem, d1.expiry), keys)
	const wantTsVaultV1PkScript = "5120168e4b2c2f796a0e54ab027def85bfa856e5e76d12d63f0f9ddfe46bf8598b93"
	if got := hex.EncodeToString(ccOtmV1.pkScript); got != wantTsVaultV1PkScript {
		t.Fatalf("Go/TS OptionVault V1 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsVaultV1PkScript)
	}
	if err := runSettle(ccOtm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 0 OTM should pay writer 100%%: %v", err)
	}
	// Primary active DIA signer (diaKey = 0) settles cleanly; wrong diaKey / out-of-range diaKey fails.
	d0 := recordedDiaPrimary
	p0 := mustBigInt(d0.rawPrice)
	sig0 := mustDecodeHex(d0.sigHex)
	ccPrimary := compileArtifact(t, art, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 0, oneBtc, callPrem, d0.expiry), keys)
	if err := runSettle(ccPrimary, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d0, p0, sig0, oracle, d0.expiry, false); err != nil {
		t.Fatalf("primary DIA signer (diaKey=0) settle should succeed: %v", err)
	}
	d0WrongKey := d0
	d0WrongKey.diaKey = 1
	if err := runSettle(ccPrimary, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d0WrongKey, p0, sig0, oracle, d0.expiry, false); err == nil {
		t.Fatal("primary DIA sig with wrong diaKey=1 must fail")
	}
	d0BadKey := d0
	d0BadKey.diaKey = 2
	if err := runSettle(ccPrimary, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d0BadKey, p0, sig0, oracle, d0.expiry, false); err == nil {
		t.Fatal("out-of-range diaKey=2 must fail")
	}
	if err := runSettle(ccOtm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: holderScript}}, d1, p1, sig1, oracle, d1.expiry, false); err == nil {
		t.Fatal("kind 0 OTM paying holder must fail")
	}

	// 0b. ITM (strike $50,000 < $58,728.26): holder = 1e8 * 872826 / 5872826 = 14,862,112; writer = 85,137,888
	ccItm := compileArtifact(t, art, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 0, oneBtc, callPrem, d1.expiry), keys)
	wantHolder0 := (oneBtc * (d1.cents - 5_000_000)) / d1.cents
	wantWriter0 := oneBtc - wantHolder0
	if wantHolder0 != 14_862_112 || wantWriter0 != 85_137_888 {
		t.Fatalf("unexpected math: holder=%d writer=%d", wantHolder0, wantWriter0)
	}
	if err := runSettle(ccItm, oneBtc, []*wire.TxOut{
		{Value: wantHolder0, PkScript: holderScript},
		{Value: wantWriter0, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 0 ITM exact split should succeed: %v", err)
	}
	// Underpaying holder by 1 sat must fail
	if err := runSettle(ccItm, oneBtc, []*wire.TxOut{
		{Value: wantHolder0 - 1, PkScript: holderScript},
		{Value: wantWriter0 + 1, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err == nil {
		t.Fatal("kind 0 ITM underpaying holder by 1 sat must fail")
	}

	// 0c. Max int64 bound test: 10 BTC (Q_MAX = 1,000,000,000 sats) settles ITM cleanly without overflow
	const tenBtc int64 = 1_000_000_000
	ccMax := compileArtifact(t, art, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 0, tenBtc, 15_000_000, d1.expiry), keys)
	hMax := (tenBtc * (d1.cents - 5_000_000)) / d1.cents
	if err := runSettle(ccMax, tenBtc, []*wire.TxOut{
		{Value: hMax, PkScript: holderScript},
		{Value: tenBtc - hMax, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 0 Q_MAX (10 BTC) settle should succeed without overflow: %v", err)
	}

	// Kind 1: Inverse Limited Put
	// 1a. ITM (strike $70,000 > $58,728.26): holder = 1e8 * 1127174 / 5872826 = 19,193,042
	putItm := compileArtifact(t, art, optionVaultArgs(1, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 7_000_000, 0, oneBtc, callPrem, d1.expiry), keys)
	wantHolder1 := (oneBtc * (7_000_000 - d1.cents)) / d1.cents
	if err := runSettle(putItm, oneBtc, []*wire.TxOut{
		{Value: wantHolder1, PkScript: holderScript},
		{Value: oneBtc - wantHolder1, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 1 ITM exact split should succeed: %v", err)
	}
	// 1b. Crash cap (strike $130,000 -> >100% capped strictly at collateral)
	putCap := compileArtifact(t, art, optionVaultArgs(1, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 13_000_000, 0, oneBtc, callPrem, d1.expiry), keys)
	if err := runSettle(putCap, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: holderScript}}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 1 crash cap should pay holder 100%%: %v", err)
	}

	// Kind 2: Bounded Put Spread with Protection Limit ($65,000 strike down to $52,000 limit; 0.2 BTC collateral)
	const spreadCol int64 = 20_000_000
	psMid := compileArtifact(t, art, optionVaultArgs(2, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 5_200_000, spreadCol, 1_000_000, d1.expiry), keys)
	wantHolder2 := (spreadCol * (6_500_000 - d1.cents)) / (6_500_000 - 5_200_000)
	if err := runSettle(psMid, spreadCol, []*wire.TxOut{
		{Value: wantHolder2, PkScript: holderScript},
		{Value: spreadCol - wantHolder2, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 2 mid-band put spread should succeed: %v", err)
	}
	// At/below Protection Limit ($80,000 strike, $60,000 limit, st = $58,728.26) -> 100% holder
	psMax := compileArtifact(t, art, optionVaultArgs(2, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 8_000_000, 6_000_000, spreadCol, 1_000_000, d1.expiry), keys)
	if err := runSettle(psMax, spreadCol, []*wire.TxOut{{Value: spreadCol, PkScript: holderScript}}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 2 below Protection Limit should pay holder 100%%: %v", err)
	}

	// Kind 3: Bounded Call Spread ($50,000 strike up to $65,000 cap; 0.2 BTC collateral)
	csMid := compileArtifact(t, art, optionVaultArgs(3, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 6_500_000, spreadCol, 1_000_000, d1.expiry), keys)
	wantHolder3 := (spreadCol * (d1.cents - 5_000_000)) / (6_500_000 - 5_000_000)
	if err := runSettle(csMid, spreadCol, []*wire.TxOut{
		{Value: wantHolder3, PkScript: holderScript},
		{Value: spreadCol - wantHolder3, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 3 mid-band call spread should succeed: %v", err)
	}

	// Kind 4: Capped Inverse Put (linear in USD between strike and limit)
	// 4a. Protect 1 BTC ($65,000 strike, $52,000 limit -> Q = 0.25 BTC = 25,000,000 sats) at $58,728.26
	//     notional = 25_000_000 * 5_200_000 / 1_300_000 = 100_000_000 (1 BTC)
	//     holder = 100_000_000 * (6_500_000 - 5_872_826) / 5_872_826 = 10,679,253 sats ($6,271.74 exact fall)
	const cipCol int64 = 25_000_000
	cipMid := compileArtifact(t, art, optionVaultArgs(4, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 5_200_000, cipCol, 1_000_000, d1.expiry), keys)
	cipNotional := (cipCol * 5_200_000) / (6_500_000 - 5_200_000)
	wantHolder4 := (cipNotional * (6_500_000 - d1.cents)) / d1.cents
	if err := runSettle(cipMid, cipCol, []*wire.TxOut{
		{Value: wantHolder4, PkScript: holderScript},
		{Value: cipCol - wantHolder4, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 4 mid-band capped inverse put should succeed: %v", err)
	}
	// 4b. Earn locking 1 BTC on same $65k/$52k terms (N = 4 BTC) gives up 4x the Protect payout
	cipEarn1 := compileArtifact(t, art, optionVaultArgs(4, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 5_200_000, oneBtc, 4_000_000, d1.expiry), keys)
	cipEarnNotional := (oneBtc * 5_200_000) / (6_500_000 - 5_200_000)
	wantHolder4Earn := (cipEarnNotional * (6_500_000 - d1.cents)) / d1.cents
	if err := runSettle(cipEarn1, oneBtc, []*wire.TxOut{
		{Value: wantHolder4Earn, PkScript: holderScript},
		{Value: oneBtc - wantHolder4Earn, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 4 Earn 1 BTC capped inverse put should succeed: %v", err)
	}
	// 4c. Below limit ($80k strike, $60k limit, st = $58,728.26) -> 100% holder
	cipMax := compileArtifact(t, art, optionVaultArgs(4, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 8_000_000, 6_000_000, cipCol, 1_000_000, d1.expiry), keys)
	if err := runSettle(cipMax, cipCol, []*wire.TxOut{{Value: cipCol, PkScript: holderScript}}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 4 below lower limit should pay holder 100%%: %v", err)
	}
	// 4d. Above strike ($55k strike, $44k limit, st = $58,728.26) -> 100% writer
	cipOtm := compileArtifact(t, art, optionVaultArgs(4, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_500_000, 4_400_000, cipCol, 1_000_000, d1.expiry), keys)
	if err := runSettle(cipOtm, cipCol, []*wire.TxOut{{Value: cipCol, PkScript: writerScript}}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 4 above strike should pay writer 100%%: %v", err)
	}
	// 4e. Max int64 bound test: Q_MAX (10 BTC) settles cleanly without overflow
	cipTen := compileArtifact(t, art, optionVaultArgs(4, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 5_200_000, tenBtc, 15_000_000, d1.expiry), keys)
	cipTenN := (tenBtc * 5_200_000) / (6_500_000 - 5_200_000)
	wantHolder4Ten := (cipTenN * (6_500_000 - d1.cents)) / d1.cents
	if err := runSettle(cipTen, tenBtc, []*wire.TxOut{
		{Value: wantHolder4Ten, PkScript: holderScript},
		{Value: tenBtc - wantHolder4Ten, PkScript: writerScript},
	}, d1, p1, sig1, oracle, d1.expiry, false); err != nil {
		t.Fatalf("kind 4 Q_MAX (10 BTC) settle should succeed without overflow: %v", err)
	}

	// Legacy V1 artifact compatibility: frozen option_vault_v1.artifact.json still settles kind 2 identically (6-item V1 witness without diaKey)
	artV1 := loadArtifact(t, "legacy/option_vault_v1.artifact.json")
	psV1 := compileArtifact(t, artV1, optionVaultArgs(2, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 5_200_000, spreadCol, 1_000_000, d1.expiry), keys)
	opV1 := dummyOutPoint(1, 0)
	txV1 := wire.NewMsgTx(3)
	txV1.AddTxIn(wire.NewTxIn(&opV1, nil, nil))
	txV1.AddTxOut(&wire.TxOut{Value: wantHolder2, PkScript: holderScript})
	txV1.AddTxOut(&wire.TxOut{Value: spreadCol - wantHolder2, PkScript: writerScript})
	prevV1 := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opV1: {Value: spreadCol, PkScript: psV1.pkScript}}}
	oracleSigV1, err := schnorr.Sign(oracle, fixDigest(d1.expiry, d1.cents, d1.sampleTime))
	if err != nil {
		t.Fatalf("sign oracle v1: %v", err)
	}
	witV1 := wire.TxWitness{
		oracleSigV1.Serialize(),
		sig1,
		int64Bytes(d1.intentExpiry),
		scriptNumBytes(mustBigInt(d1.nonce)),
		int64Bytes(d1.sampleTime),
		scriptNumBytes(p1),
	}
	if err := execArkadeLeaf(t, psV1, "settle", "settle", emulator.PubKey(), txV1, 0, prevV1, witV1); err != nil {
		t.Fatalf("legacy V1 kind 2 put spread must remain settleable: %v", err)
	}

	// Security rejections
	if err := runSettle(ccOtm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d1, p1, sig1, stranger, d1.expiry, false); err == nil {
		t.Fatal("wrong oracle signer must fail")
	}
	if err := runSettle(ccOtm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d1, p1, sig1, oracle, d1.expiry+300, false); err == nil {
		t.Fatal("oracle sig for wrong expiry must fail")
	}
	badSig := append([]byte(nil), sig1...)
	badSig[0] ^= 0x01
	if err := runSettle(ccOtm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d1, p1, badSig, oracle, d1.expiry, false); err == nil {
		t.Fatal("tampered DIA signature must fail")
	}
	if err := runSettle(ccOtm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d1, p1, sig1, oracle, d1.expiry, true); err == nil {
		t.Fatal("extra input must fail tx.numInputs == 1")
	}
}

func TestOptionVaultRefundReboardClose(t *testing.T) {
	writer := privKeyFromByte(21)
	holder := privKeyFromByte(22)
	backup := privKeyFromByte(23)
	server := privKeyFromByte(24)
	emulator := privKeyFromByte(25)
	oracle := privKeyFromByte(26)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	writerScript := p2trScript(xOnlyPub(writer))
	holderScript := p2trScript(xOnlyPub(holder))
	art := loadArtifact(t, "option_vault.artifact.json")

	const col int64 = 100_000_000
	const prem int64 = 1_500_000
	now := time.Now().Unix()

	// Refund before expiry + voidAfter must fail
	recentExp := (now - 3600) - ((now - 3600) % 300)
	vRecent := compileArtifact(t, art, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 9_500_000, 0, col, prem, recentExp), keys)
	op0 := dummyOutPoint(3, 0)
	txRef := wire.NewMsgTx(3)
	txRef.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	txRef.AddTxOut(wire.NewTxOut(prem, holderScript))
	txRef.AddTxOut(wire.NewTxOut(col-prem, writerScript))
	prevRecent := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op0: {Value: col, PkScript: vRecent.pkScript}}}
	if err := execArkadeLeaf(t, vRecent, "refund", "refund", emulator.PubKey(), txRef, 0, prevRecent, nil); err == nil {
		t.Fatal("refund before voidAfter must fail")
	}

	// Refund after expiry + voidAfter succeeds (makes both side 0 and side 1 whole)
	oldExp := (now - testVoidAfter - 600) - ((now - testVoidAfter - 600) % 300)
	vOld := compileArtifact(t, art, optionVaultArgs(0, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 9_500_000, 0, col, prem, oldExp), keys)
	prevOld := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op0: {Value: col, PkScript: vOld.pkScript}}}
	if err := execArkadeLeaf(t, vOld, "refund", "refund", emulator.PubKey(), txRef, 0, prevOld, nil); err != nil {
		t.Fatalf("refund after voidAfter should succeed: %v", err)
	}

	// Reboard preserves script & value in v2 intent
	opDummy := dummyOutPoint(4, 0)
	opVault := dummyOutPoint(5, 0)
	txReb := wire.NewMsgTx(2)
	txReb.AddTxIn(wire.NewTxIn(&opDummy, nil, nil))
	txReb.AddTxIn(wire.NewTxIn(&opVault, nil, nil))
	txReb.AddTxOut(wire.NewTxOut(col, vRecent.pkScript))
	prevReb := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opDummy: {Value: 0, PkScript: writerScript},
		opVault: {Value: col, PkScript: vRecent.pkScript},
	}}
	if err := execArkadeLeaf(t, vRecent, "reboard", "reboard", emulator.PubKey(), txReb, 1, prevReb, nil,
		arkade.WithIntentMessage(`{"type":"register","onchain_output_indexes":[]}`),
	); err != nil {
		t.Fatalf("reboard register should succeed: %v", err)
	}

	// Cooperative 2-of-2 close
	txClose := wire.NewMsgTx(3)
	txClose.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	txClose.AddTxOut(wire.NewTxOut(col, writerScript))
	tapLeaf := txscript.NewTapLeaf(txscript.BaseLeafVersion, vRecent.leafScripts["close"])
	sighash, err := arkade.CalcArkadeScriptSignatureHash(txscript.NewTxSigHashes(txClose, prevRecent), txscript.SigHashDefault, txClose, 0, prevRecent, tapLeaf)
	if err != nil {
		t.Fatalf("sighash: %v", err)
	}
	wSig, _ := schnorr.Sign(writer, sighash)
	hSig, _ := schnorr.Sign(holder, sighash)
	if err := execArkadeLeaf(t, vRecent, "close", "close", emulator.PubKey(), txClose, 0, prevRecent, wire.TxWitness{hSig.Serialize(), wSig.Serialize()}); err != nil {
		t.Fatalf("2-of-2 close should succeed: %v", err)
	}
}

func TestOptionIntentSide0AndSide1(t *testing.T) {
	user := privKeyFromByte(31)
	solver := privKeyFromByte(32)
	vaultKey := privKeyFromByte(33)
	server := privKeyFromByte(34)
	emulator := privKeyFromByte(35)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	userScript := p2trScript(xOnlyPub(user))
	solverScript := p2trScript(xOnlyPub(solver))
	vaultScript := p2trScript(xOnlyPub(vaultKey))
	now := time.Now().Unix()
	art := loadArtifact(t, "option_intent.artifact.json")

	const col int64 = 100_000_000
	const prem int64 = 1_500_000

	// Side 0 (Covered Call / Earn): user locks 1 BTC collateral; solver pays upfront premium to user (out 0) and funds vault (out 1)
	intent0 := compileArtifact(t, art, optionIntentArgs(user.PubKey(), userScript, solverScript, vaultScript, 0, col, prem, now+600), keys)
	op0 := dummyOutPoint(7, 0)
	op1 := dummyOutPoint(8, 0)
	tx0 := wire.NewMsgTx(3)
	tx0.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	tx0.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	tx0.AddTxOut(wire.NewTxOut(prem, userScript))
	tx0.AddTxOut(wire.NewTxOut(col, vaultScript))
	prev0 := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0: {Value: col, PkScript: intent0.pkScript},
		op1: {Value: prem, PkScript: solverScript},
	}}
	if err := execArkadeLeaf(t, intent0, "finalize", "finalize", emulator.PubKey(), tx0, 0, prev0, nil); err != nil {
		t.Fatalf("side 0 Covered Call finalize should succeed: %v", err)
	}
	// Underpaying user premium by 1 sat must fail
	tx0Short := tx0.Copy()
	tx0Short.TxOut[0].Value = prem - 1
	if err := execArkadeLeaf(t, intent0, "finalize", "finalize", emulator.PubKey(), tx0Short, 0, prev0, nil); err == nil {
		t.Fatal("side 0 underpaying user premium must fail")
	}

	// Side 1 (Buy Protection): user locks premium; solver takes premium (out 0) and funds vault (out 1)
	intent1 := compileArtifact(t, art, optionIntentArgs(user.PubKey(), userScript, solverScript, vaultScript, 1, col, prem, now+600), keys)
	tx1 := wire.NewMsgTx(3)
	tx1.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	tx1.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	tx1.AddTxOut(wire.NewTxOut(prem, solverScript))
	tx1.AddTxOut(wire.NewTxOut(col, vaultScript))
	prev1 := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0: {Value: prem, PkScript: intent1.pkScript},
		op1: {Value: col, PkScript: solverScript},
	}}
	if err := execArkadeLeaf(t, intent1, "finalize", "finalize", emulator.PubKey(), tx1, 0, prev1, nil); err != nil {
		t.Fatalf("side 1 Protect finalize should succeed: %v", err)
	}

	// Cancel & cancelCltv after deadline
	expIntent := compileArtifact(t, art, optionIntentArgs(user.PubKey(), userScript, solverScript, vaultScript, 0, col, prem, now-60), keys)
	txCan := wire.NewMsgTx(3)
	txCan.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	txCan.AddTxOut(wire.NewTxOut(col, userScript))
	prevCan := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op0: {Value: col, PkScript: expIntent.pkScript}}}
	if err := execArkadeLeaf(t, expIntent, "cancel", "cancel", emulator.PubKey(), txCan, 0, prevCan, nil); err != nil {
		t.Fatalf("side 0 cancel after deadline should succeed: %v", err)
	}
	if err := execArkadeLeaf(t, expIntent, "cancelAuto", "cancelCltv", emulator.PubKey(), txCan, 0, prevCan, nil); err != nil {
		t.Fatalf("side 0 cancelCltv after deadline should succeed: %v", err)
	}
}

func TestTokenizedPoolIssueBurnSettleRedeemReboard(t *testing.T) {
	oracle := privKeyFromByte(41)
	pulse := privKeyFromByte(42)
	mm := privKeyFromByte(43)
	server := privKeyFromByte(44)
	emulator := privKeyFromByte(45)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	mmScript := p2trScript(xOnlyPub(mm))
	art := loadArtifact(t, "tokenized_pool.artifact.json")

	var ctrlTxid, longTxid, shortTxid [32]byte
	ctrlTxid[0] = 0xaa
	longTxid[0] = 0xbb
	shortTxid[0] = 0xcc

	d1 := recordedDia1 // $58,728.26
	p1 := mustBigInt(d1.rawPrice)
	sig1 := mustDecodeHex(d1.sigHex)

	// Kind 0: Monthly Bitcoin Discount Certificate / Covered Call pool (1 unit = 10,000,000 sats = 0.1 BTC; strike $50,000)
	const unitCol int64 = 10_000_000
	const strike int64 = 5_000_000
	pool := compileArtifact(t, art, poolArgs(0, strike, 0, unitCol, d1.expiry, oracle.PubKey(), pulse.PubKey(), ctrlTxid, longTxid, shortTxid), keys)
	const wantTsPoolV2PkScript = "5120eb1d9c9e73f48537c1699048864102a35accb90d428297129c5fd93dc6295ca6"
	if got := hex.EncodeToString(pool.pkScript); got != wantTsPoolV2PkScript {
		t.Fatalf("Go/TS TokenizedPool V2 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsPoolV2PkScript)
	}
	artPoolV1 := loadArtifact(t, "legacy/tokenized_pool_v1.artifact.json")
	poolV1 := compileArtifact(t, artPoolV1, poolArgs(0, strike, 0, unitCol, d1.expiry, oracle.PubKey(), pulse.PubKey(), ctrlTxid, longTxid, shortTxid), keys)
	const wantTsPoolV1PkScript = "51209ee737e67d8fc5cff6f8bcc9dd16860729883675bb180cc734110039b92546ba"
	if got := hex.EncodeToString(poolV1.pkScript); got != wantTsPoolV1PkScript {
		t.Fatalf("Go/TS TokenizedPool V1 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsPoolV1PkScript)
	}

	// Build prevTx for unsettled pool coin (pot = DUST = 330 sats, 1 unit of ctrlId)
	prevUnsettled := wire.NewMsgTx(3)
	prevUnsettled.AddTxOut(wire.NewTxOut(testDust, pool.pkScript))
	prevUnsettled.AddTxOut(makeExtTxOut(t, []asset.AssetGroup{
		makeGroup(t, ctrlTxid, nil, []asset.AssetOutput{assetOut(t, 0, 1)}),
	}, nil))
	opPool0 := dummyOutPoint(50, 0)
	opMm := dummyOutPoint(51, 0)

	// 1. Issue q = 2 units (+20,000,000 sats into pool, mint 2 longId + 2 shortId to MM)
	txIssue := wire.NewMsgTx(3)
	txIssue.AddTxIn(wire.NewTxIn(&opPool0, nil, nil))
	txIssue.AddTxIn(wire.NewTxIn(&opMm, nil, nil))
	txIssue.AddTxOut(wire.NewTxOut(testDust+2*unitCol, pool.pkScript))
	txIssue.AddTxOut(wire.NewTxOut(1_000, mmScript))
	txIssue.AddTxOut(makeExtTxOut(t, []asset.AssetGroup{
		makeGroup(t, ctrlTxid, []asset.AssetInput{assetIn(t, 0, 1)}, []asset.AssetOutput{assetOut(t, 0, 1)}),
		makeGroup(t, longTxid, nil, []asset.AssetOutput{assetOut(t, 1, 2)}),
		makeGroup(t, shortTxid, nil, []asset.AssetOutput{assetOut(t, 1, 2)}),
	}, nil))
	prevIssue := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opPool0: {Value: testDust, PkScript: pool.pkScript},
			opMm:    {Value: 2*unitCol + 1_000, PkScript: mmScript},
		},
		arkTxs: map[wire.OutPoint]*wire.MsgTx{opPool0: prevUnsettled},
	}
	if err := execArkadeLeaf(t, pool, "issue", "issue", emulator.PubKey(), txIssue, 0, prevIssue, wire.TxWitness{int64Bytes(2)}); err != nil {
		t.Fatalf("pool issue(2) should succeed: %v", err)
	}

	// 2. Burn q = 1 unit (-10,000,000 sats from pool, burn 1 longId + 1 shortId)
	opPool1 := dummyOutPoint(52, 0)
	opMmTokens := dummyOutPoint(53, 0)
	txBurn := wire.NewMsgTx(3)
	txBurn.AddTxIn(wire.NewTxIn(&opPool1, nil, nil))
	txBurn.AddTxIn(wire.NewTxIn(&opMmTokens, nil, nil))
	txBurn.AddTxOut(wire.NewTxOut(testDust+unitCol, pool.pkScript))
	txBurn.AddTxOut(wire.NewTxOut(unitCol+1_000, mmScript))
	txBurn.AddTxOut(makeExtTxOut(t, []asset.AssetGroup{
		makeGroup(t, ctrlTxid, []asset.AssetInput{assetIn(t, 0, 1)}, []asset.AssetOutput{assetOut(t, 0, 1)}),
		makeGroup(t, longTxid, []asset.AssetInput{assetIn(t, 1, 2)}, []asset.AssetOutput{assetOut(t, 1, 1)}),
		makeGroup(t, shortTxid, []asset.AssetInput{assetIn(t, 1, 2)}, []asset.AssetOutput{assetOut(t, 1, 1)}),
	}, nil))
	prevBurn := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opPool1:    {Value: testDust + 2*unitCol, PkScript: pool.pkScript},
			opMmTokens: {Value: 1_000, PkScript: mmScript},
		},
		arkTxs: map[wire.OutPoint]*wire.MsgTx{opPool1: txIssue},
	}
	if err := execArkadeLeaf(t, pool, "burn", "burn", emulator.PubKey(), txBurn, 0, prevBurn, wire.TxWitness{int64Bytes(1)}); err != nil {
		t.Fatalf("pool burn(1) should succeed: %v", err)
	}

	// 3. Settle with real DIA + oracle dual CSFS -> locks 8-byte st into STATE_PACKET (32)
	opPool2 := dummyOutPoint(54, 0)
	stateBytes := leUint64(uint64(d1.cents))
	txSettle := wire.NewMsgTx(3)
	txSettle.AddTxIn(wire.NewTxIn(&opPool2, nil, nil))
	txSettle.AddTxOut(wire.NewTxOut(testDust+unitCol, pool.pkScript))
	txSettle.AddTxOut(makeExtTxOut(t, []asset.AssetGroup{
		makeGroup(t, ctrlTxid, []asset.AssetInput{assetIn(t, 0, 1)}, []asset.AssetOutput{assetOut(t, 0, 1)}),
	}, stateBytes))
	prevSettle := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opPool2: {Value: testDust + unitCol, PkScript: pool.pkScript},
		},
		arkTxs: map[wire.OutPoint]*wire.MsgTx{opPool2: txBurn},
	}
	oracleSig, err := schnorr.Sign(oracle, fixDigest(d1.expiry, d1.cents, d1.sampleTime))
	if err != nil {
		t.Fatalf("sign oracle: %v", err)
	}
	settleWit := wire.TxWitness{
		oracleSig.Serialize(),
		sig1,
		int64Bytes(d1.diaKey),
		int64Bytes(d1.intentExpiry),
		scriptNumBytes(mustBigInt(d1.nonce)),
		int64Bytes(d1.sampleTime),
		scriptNumBytes(p1),
	}
	if err := execArkadeLeaf(t, pool, "settle", "settle", emulator.PubKey(), txSettle, 0, prevSettle, settleWit); err != nil {
		t.Fatalf("pool settle with real DIA sig should succeed: %v", err)
	}

	// 4. Redeem short leg (1 Bitcoin Discount Certificate unit): shortPay = unitCol - floor(unitCol*(st-strike)/st)
	longPay := (unitCol * (d1.cents - strike)) / d1.cents
	shortPay := unitCol - longPay
	opPool3 := dummyOutPoint(55, 0)
	opHolder := dummyOutPoint(56, 0)
	txRedeemShort := wire.NewMsgTx(3)
	txRedeemShort.AddTxIn(wire.NewTxIn(&opPool3, nil, nil))
	txRedeemShort.AddTxIn(wire.NewTxIn(&opHolder, nil, nil))
	txRedeemShort.AddTxOut(wire.NewTxOut(testDust+unitCol-shortPay, pool.pkScript))
	txRedeemShort.AddTxOut(wire.NewTxOut(shortPay+1_000, mmScript))
	txRedeemShort.AddTxOut(makeExtTxOut(t, []asset.AssetGroup{
		makeGroup(t, ctrlTxid, []asset.AssetInput{assetIn(t, 0, 1)}, []asset.AssetOutput{assetOut(t, 0, 1)}),
		makeGroup(t, shortTxid, []asset.AssetInput{assetIn(t, 1, 1)}, nil),
	}, stateBytes))
	prevRedeem := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opPool3:  {Value: testDust + unitCol, PkScript: pool.pkScript},
			opHolder: {Value: 1_000, PkScript: mmScript},
		},
		arkTxs: map[wire.OutPoint]*wire.MsgTx{opPool3: txSettle},
	}
	// Witness order for redeem(qLong, qShort): [qShort, qLong]
	if err := execArkadeLeaf(t, pool, "redeem", "redeem", emulator.PubKey(), txRedeemShort, 0, prevRedeem, wire.TxWitness{int64Bytes(1), int64Bytes(0)}); err != nil {
		t.Fatalf("pool redeem(0, 1) Bitcoin Discount Certificate should succeed: %v", err)
	}

	// 5. Reboard settled pool preserves ctrlId + STATE_PACKET
	opDummy := dummyOutPoint(57, 0)
	txReb := wire.NewMsgTx(2)
	txReb.AddTxIn(wire.NewTxIn(&opDummy, nil, nil))
	txReb.AddTxIn(wire.NewTxIn(&opPool3, nil, nil))
	txReb.AddTxOut(wire.NewTxOut(testDust+unitCol, pool.pkScript))
	txReb.AddTxOut(makeExtTxOut(t, []asset.AssetGroup{
		makeGroup(t, ctrlTxid, []asset.AssetInput{assetIn(t, 1, 1)}, []asset.AssetOutput{assetOut(t, 0, 1)}),
	}, stateBytes))
	prevReb := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opDummy: {Value: 0, PkScript: mmScript},
			opPool3: {Value: testDust + unitCol, PkScript: pool.pkScript},
		},
		arkTxs: map[wire.OutPoint]*wire.MsgTx{opPool3: txSettle},
	}
	if err := execArkadeLeaf(t, pool, "reboard", "reboard", emulator.PubKey(), txReb, 1, prevReb, nil,
		arkade.WithIntentMessage(`{"type":"register","onchain_output_indexes":[]}`),
	); err != nil {
		t.Fatalf("settled pool reboard should succeed: %v", err)
	}
}
