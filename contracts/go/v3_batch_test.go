package contractstest

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"testing"
	"time"

	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("decode hex: %v", err)
	}
	return b
}

func makeCloseDeadlineTxOut(t *testing.T, payload []byte) *wire.TxOut {
	t.Helper()
	ext := extension.Extension{
		extension.UnknownPacket{
			PacketType: 33,
			Data:       payload,
		},
	}
	script, err := ext.Serialize()
	if err != nil {
		t.Fatalf("serialize extension packet 33: %v", err)
	}
	return wire.NewTxOut(0, script)
}

func batchIntentArgs(
	userPk *btcec.PublicKey,
	userScript []byte,
	userDeposit, userPayout, legCount int64,
	opts [4][]byte,
	cols [4]int64,
	deadline int64,
) map[string][]byte {
	zero32 := make([]byte, 32)
	prog := func(s []byte) []byte {
		if len(s) == 34 {
			return s[2:]
		}
		return zero32
	}
	return map[string][]byte{
		"userPk":             schnorr.SerializePubKey(userPk),
		"userScript.program": userScript[2:],
		"userScript.version": int64Bytes(1),
		"userDeposit":        int64Bytes(userDeposit),
		"userPayout":         int64Bytes(userPayout),
		"legCount":           int64Bytes(legCount),
		"opt0.program":       prog(opts[0]),
		"opt0.version":       int64Bytes(1),
		"col0":               int64Bytes(cols[0]),
		"opt1.program":       prog(opts[1]),
		"opt1.version":       int64Bytes(1),
		"col1":               int64Bytes(cols[1]),
		"opt2.program":       prog(opts[2]),
		"opt2.version":       int64Bytes(1),
		"col2":               int64Bytes(cols[2]),
		"opt3.program":       prog(opts[3]),
		"opt3.version":       int64Bytes(1),
		"col3":               int64Bytes(cols[3]),
		"deadline":           int64Bytes(deadline),
		"exit":               int64Bytes(exitSequence(testExitDelay)),
	}
}

// H3 mandatory cross-language parity test:
// Deserializes REAL TypeScript `buildOptionClose()` off-chain arkTxs (carrying checkpoint outpoint,
// holder & writer payouts, P2A anchor output `51024e73`, `ARK` extension `EmulatorPacket` with
// non-zero 64-byte dummy witnesses, and for V3 co-located `UnknownPacket(33)`), computes
// `arkade.CalcArkadeScriptSignatureHash` against the checkpoint output prevout, and asserts exact
// byte-for-byte match against `protocol/arkade-sighash.ts`.
func TestArkadeTapSighashRealBuildParity(t *testing.T) {
	cpOutScript := mustHex(t, "512013277f2e3ebfca4d9b0f036ee40986471f99ff3618702890de46b5926a42ddb4")
	const cpOutValue int64 = 100_000_000
	leafScript := mustHex(t, "2079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20a1257fa154ba24920802226c4231779c23acebb1b5745a648f6b402a23ca4541ac")
	tapLeaf := txscript.NewTapLeaf(txscript.BaseLeafVersion, leafScript)

	vectors := []struct {
		name     string
		arkTxHex string
		wantHex  string
	}{
		{
			name:     "v2_no_pkt33",
			arkTxHex: "0300000001f6fafc6725153a88af261fa4ad2434f902a2c9e2293b2f7b98dcd495ad04d1eb0000000000ffffffff04c0c62d000000000022512086efa006817e00af4a34ba2ddd5440eae71e36bc85a608c19e15cbbe806a1574401ac80500000000225120b8094845cefd7db429aff64ce36dce511ac4f71192f4c90806ec88268764ba5c0000000000000000d56a4cd241524b01cc010100004420f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ad20e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13ac83024022222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222401111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111100000000000000000451024e7300000000",
			wantHex:  "ae6b26ebe8a4a2ea0aff5fcef64d3464ec3e1a7e8ca6d69e0a30baaf17dd8324",
		},
		{
			name:     "v3_pkt33",
			arkTxHex: "0300000001f6fafc6725153a88af261fa4ad2434f902a2c9e2293b2f7b98dcd495ad04d1eb0000000000ffffffff04c0c62d000000000022512086efa006817e00af4a34ba2ddd5440eae71e36bc85a608c19e15cbbe806a1574401ac80500000000225120b8094845cefd7db429aff64ce36dce511ac4f71192f4c90806ec88268764ba5c0000000000000000df6a4cdc41524b21081ed2496b0000000001cc010100004420f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ad20e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13ac83024022222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222401111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111100000000000000000451024e7300000000",
			wantHex:  "6217eb95dc6b277fc29ba12d40c5e3aa2b361b2caa5df3634543ca887a359ed6",
		},
	}

	for _, vec := range vectors {
		t.Run(vec.name, func(t *testing.T) {
			tx := wire.NewMsgTx(3)
			if err := tx.Deserialize(bytes.NewReader(mustHex(t, vec.arkTxHex))); err != nil {
				t.Fatalf("deserialize arkTx: %v", err)
			}
			prevOut := tx.TxIn[0].PreviousOutPoint
			fetcher := &mockPrevOuts{
				outputs: map[wire.OutPoint]*wire.TxOut{
					prevOut: {Value: cpOutValue, PkScript: cpOutScript},
				},
			}
			got, err := arkade.CalcArkadeScriptSignatureHash(
				txscript.NewTxSigHashes(tx, fetcher),
				txscript.SigHashDefault,
				tx,
				0,
				fetcher,
				tapLeaf,
			)
			if err != nil {
				t.Fatalf("CalcArkadeScriptSignatureHash: %v", err)
			}
			gotHex := hex.EncodeToString(got)
			if gotHex != vec.wantHex {
				t.Fatalf("TS/Go ArkadeTapSighash mismatch for %s:\n  go: %s\n  ts: %s", vec.name, gotHex, vec.wantHex)
			}
		})
	}
}

func TestOptionVaultV3Kind5Kind6AndCloseExpiry(t *testing.T) {
	writer := privKeyFromByte(61)
	holder := privKeyFromByte(62)
	oracle := privKeyFromByte(63)
	backup := privKeyFromByte(64)
	server := privKeyFromByte(65)
	emulator := privKeyFromByte(66)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}
	writerScript := p2trScript(xOnlyPub(writer))
	holderScript := p2trScript(xOnlyPub(holder))

	artV3 := loadArtifact(t, "option_vault.artifact.json")
	artV2 := loadArtifact(t, "legacy/option_vault_v2.artifact.json")

	d1 := recordedDia1 // cents = 5_872_826 ($58,728.26)
	p1 := mustBigInt(d1.rawPrice)
	sig1 := mustHex(t, d1.sigHex)
	const oneBtc int64 = 100_000_000
	const tenBtc int64 = 1_000_000_000 // Q_MAX

	settleV3 := func(v compiledContract, col int64, outs []*wire.TxOut) error {
		op := dummyOutPoint(70, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op, nil, nil))
		for _, o := range outs {
			tx.AddTxOut(o)
		}
		prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op: {Value: col, PkScript: v.pkScript}}}
		oSig, err := schnorr.Sign(oracle, fixDigest(d1.expiry, d1.cents, d1.sampleTime))
		if err != nil {
			t.Fatalf("oracle sign: %v", err)
		}
		wit := wire.TxWitness{
			oSig.Serialize(),
			sig1,
			int64Bytes(d1.diaKey),
			int64Bytes(d1.intentExpiry),
			scriptNumBytes(mustBigInt(d1.nonce)),
			int64Bytes(d1.sampleTime),
			scriptNumBytes(p1),
		}
		return execArkadeLeaf(t, v, "settle", "settle", emulator.PubKey(), tx, 0, prev, wit)
	}

	// H4: Kind 5 USD-flat vertical call spread — st = $58,728.26
	// 5a. Mid-band: K=$50k, L=$65k
	v5Mid := compileArtifact(t, artV3, optionVaultArgs(5, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 6_500_000, oneBtc, 2_000_000, d1.expiry), keys)
	n5Mid := (oneBtc * 6_500_000) / (6_500_000 - 5_000_000)
	ph5Mid := (n5Mid * (d1.cents - 5_000_000)) / d1.cents
	if err := settleV3(v5Mid, oneBtc, []*wire.TxOut{
		{Value: ph5Mid, PkScript: holderScript},
		{Value: oneBtc - ph5Mid, PkScript: writerScript},
	}); err != nil {
		t.Fatalf("kind 5 mid-band should succeed: %v", err)
	}

	// 5b. Above cap (st = $58,728.26 > L = $40k, K = $30k): holder receives flat USD = Q * L, NOT full BTC!
	v5Cap := compileArtifact(t, artV3, optionVaultArgs(5, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 3_000_000, 4_000_000, oneBtc, 2_000_000, d1.expiry), keys)
	n5Cap := (oneBtc * 4_000_000) / (4_000_000 - 3_000_000)
	ph5Cap := (n5Cap * (4_000_000 - 3_000_000)) / d1.cents
	if ph5Cap >= oneBtc {
		t.Fatalf("kind 5 above cap must pay < collateral BTC to stay USD-flat, got %d", ph5Cap)
	}
	if err := settleV3(v5Cap, oneBtc, []*wire.TxOut{
		{Value: ph5Cap, PkScript: holderScript},
		{Value: oneBtc - ph5Cap, PkScript: writerScript},
	}); err != nil {
		t.Fatalf("kind 5 above-cap USD-flat settle should succeed: %v", err)
	}

	// 5c. OTM (K=$65k, L=$75k, st=$58,728.26) -> 100% writer
	v5Otm := compileArtifact(t, artV3, optionVaultArgs(5, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 6_500_000, 7_500_000, oneBtc, 2_000_000, d1.expiry), keys)
	if err := settleV3(v5Otm, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}); err != nil {
		t.Fatalf("kind 5 OTM should pay 100%% writer: %v", err)
	}

	// 5d. Q_MAX (10 BTC) overflow safety
	v5Max := compileArtifact(t, artV3, optionVaultArgs(5, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 6_500_000, tenBtc, 10_000_000, d1.expiry), keys)
	n5Max := (tenBtc * 6_500_000) / (6_500_000 - 5_000_000)
	ph5Max := (n5Max * (d1.cents - 5_000_000)) / d1.cents
	if err := settleV3(v5Max, tenBtc, []*wire.TxOut{
		{Value: ph5Max, PkScript: holderScript},
		{Value: tenBtc - ph5Max, PkScript: writerScript},
	}); err != nil {
		t.Fatalf("kind 5 Q_MAX settle should succeed without overflow: %v", err)
	}

	// Frozen V2 rejects kind 5!
	v2Bad := compileArtifact(t, artV2, optionVaultArgs(5, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 6_500_000, oneBtc, 2_000_000, d1.expiry), keys)
	if err := settleV3(v2Bad, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}); err == nil {
		t.Fatalf("frozen V2 vault must reject kind 5")
	}

	// Kind 6 single-vault 1x-collateral straddle & strangle
	// 6a. Call wing ITM (straddle K = L = $50k, st = $58,728.26)
	v6Call := compileArtifact(t, artV3, optionVaultArgs(6, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 5_000_000, oneBtc, 5_000_000, d1.expiry), keys)
	ph6Call := (oneBtc * (d1.cents - 5_000_000)) / d1.cents
	if err := settleV3(v6Call, oneBtc, []*wire.TxOut{
		{Value: ph6Call, PkScript: holderScript},
		{Value: oneBtc - ph6Call, PkScript: writerScript},
	}); err != nil {
		t.Fatalf("kind 6 straddle call wing should succeed: %v", err)
	}

	// 6b. Put wing ITM (strangle K=$70k, L=$80k, st=$58,728.26)
	v6Put := compileArtifact(t, artV3, optionVaultArgs(6, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 7_000_000, 8_000_000, tenBtc, 5_000_000, d1.expiry), keys)
	ph6Put := (tenBtc * (7_000_000 - d1.cents)) / d1.cents
	if err := settleV3(v6Put, tenBtc, []*wire.TxOut{
		{Value: ph6Put, PkScript: holderScript},
		{Value: tenBtc - ph6Put, PkScript: writerScript},
	}); err != nil {
		t.Fatalf("kind 6 strangle put wing at Q_MAX should succeed: %v", err)
	}

	// 6c. Inside strangle deadzone (K=$50k, L=$70k, st=$58,728.26) -> 100% writer
	v6Dead := compileArtifact(t, artV3, optionVaultArgs(6, writer.PubKey(), holder.PubKey(), oracle.PubKey(), backup.PubKey(), writerScript, holderScript, 5_000_000, 7_000_000, oneBtc, 5_000_000, d1.expiry), keys)
	if err := settleV3(v6Dead, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}); err != nil {
		t.Fatalf("kind 6 inside strangle band should pay 100%% writer: %v", err)
	}

	// H2: V3 close() with optional packet(33) expiry deadline
	now := time.Now().Unix()
	opC := dummyOutPoint(71, 0)
	prevC := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opC: {Value: oneBtc, PkScript: v5Mid.pkScript}}}
	closeLeaf := txscript.NewTapLeaf(txscript.BaseLeafVersion, v5Mid.leafScripts["close"])

	runClose := func(pkt33 []byte) error {
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&opC, nil, nil))
		tx.AddTxOut(wire.NewTxOut(3_000_000, holderScript))
		tx.AddTxOut(wire.NewTxOut(oneBtc-3_000_000, writerScript))
		if pkt33 != nil {
			tx.AddTxOut(makeCloseDeadlineTxOut(t, pkt33))
		}
		sh, err := arkade.CalcArkadeScriptSignatureHash(txscript.NewTxSigHashes(tx, prevC), txscript.SigHashDefault, tx, 0, prevC, closeLeaf)
		if err != nil {
			t.Fatalf("close sighash: %v", err)
		}
		ws, _ := schnorr.Sign(writer, sh)
		hs, _ := schnorr.Sign(holder, sh)
		return execArkadeLeaf(t, v5Mid, "close", "close", emulator.PubKey(), tx, 0, prevC, wire.TxWitness{hs.Serialize(), ws.Serialize()})
	}

	// Valid future packet(33) succeeds.
	futureBuf := make([]byte, 8)
	binary.LittleEndian.PutUint64(futureBuf, uint64(now+600))
	if err := runClose(futureBuf); err != nil {
		t.Fatalf("V3 close with valid future packet(33) should succeed: %v", err)
	}
	// Expired packet(33) MUST fail!
	pastBuf := make([]byte, 8)
	binary.LittleEndian.PutUint64(pastBuf, uint64(now-60))
	if err := runClose(pastBuf); err == nil {
		t.Fatalf("V3 close with expired packet(33) must fail")
	}
	// Wrong-length packet(33) MUST fail!
	if err := runClose([]byte{1, 2, 3, 4}); err == nil {
		t.Fatalf("V3 close with 4-byte packet(33) must fail")
	}
	// Omitted packet(33) still succeeds for backwards-compatible manual 2-of-2 close.
	if err := runClose(nil); err != nil {
		t.Fatalf("V3 close without packet(33) should succeed: %v", err)
	}
}

func TestBatchOptionIntentV1(t *testing.T) {
	user := privKeyFromByte(81)
	desk := privKeyFromByte(82)
	builder := privKeyFromByte(83)
	server := privKeyFromByte(84)
	emulator := privKeyFromByte(85)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	userScript := p2trScript(xOnlyPub(user))
	deskScript := p2trScript(xOnlyPub(desk))
	builderScript := p2trScript(xOnlyPub(builder))
	vScripts := [4][]byte{
		p2trScript(xOnlyPub(privKeyFromByte(90))),
		p2trScript(xOnlyPub(privKeyFromByte(91))),
		p2trScript(xOnlyPub(privKeyFromByte(92))),
		p2trScript(xOnlyPub(privKeyFromByte(93))),
	}

	art := loadArtifact(t, "batch_option_intent.artifact.json")
	now := time.Now().Unix()

	// 1. 2-leg net debit (userDeposit = 5M, userPayout = 0), exact funding + unconstrained builder & solver change.
	bi2 := compileArtifact(t, art, batchIntentArgs(
		user.PubKey(), userScript, 5_000_000, 0, 2,
		[4][]byte{vScripts[0], vScripts[1], nil, nil},
		[4]int64{100_000_000, 100_000_000, 0, 0},
		now+600,
	), keys)
	op0 := dummyOutPoint(91, 0)
	opDesk := dummyOutPoint(92, 0)
	tx2 := wire.NewMsgTx(3)
	tx2.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	tx2.AddTxIn(wire.NewTxIn(&opDesk, nil, nil))
	tx2.AddTxOut(wire.NewTxOut(100_000_000, vScripts[0]))
	tx2.AddTxOut(wire.NewTxOut(100_000_000, vScripts[1]))
	tx2.AddTxOut(wire.NewTxOut(50_000, builderScript))
	tx2.AddTxOut(wire.NewTxOut(4_950_000, deskScript))
	prev2 := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0:    {Value: 5_000_000, PkScript: bi2.pkScript},
		opDesk: {Value: 200_000_000, PkScript: deskScript},
	}}
	if err := execArkadeLeaf(t, bi2, "finalize", "finalize", emulator.PubKey(), tx2, 0, prev2, nil); err != nil {
		t.Fatalf("2-leg exact net debit should succeed: %v", err)
	}

	// 2. M2 overfunded deposit (locked = 5_010_000, change = 10_000 > DUST): MUST pay change to userScript at out[2].
	prevOver := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0:    {Value: 5_010_000, PkScript: bi2.pkScript},
		opDesk: {Value: 200_000_000, PkScript: deskScript},
	}}
	if err := execArkadeLeaf(t, bi2, "finalize", "finalize", emulator.PubKey(), tx2, 0, prevOver, nil); err == nil {
		t.Fatalf("overfunded 2-leg batch omitting user change output must fail")
	}
	txOver := wire.NewMsgTx(3)
	txOver.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	txOver.AddTxIn(wire.NewTxIn(&opDesk, nil, nil))
	txOver.AddTxOut(wire.NewTxOut(100_000_000, vScripts[0]))
	txOver.AddTxOut(wire.NewTxOut(100_000_000, vScripts[1]))
	txOver.AddTxOut(wire.NewTxOut(10_000, userScript))
	txOver.AddTxOut(wire.NewTxOut(5_000_000, deskScript))
	if err := execArkadeLeaf(t, bi2, "finalize", "finalize", emulator.PubKey(), txOver, 0, prevOver, nil); err != nil {
		t.Fatalf("overfunded 2-leg batch with user change at out[2] should succeed: %v", err)
	}

	// 3. 4-leg iron condor with net credit userPayout = 2_000_000 at out[4] + builder at out[5] + solver change at out[6].
	bi4 := compileArtifact(t, art, batchIntentArgs(
		user.PubKey(), userScript, 40_000_000, 2_000_000, 4,
		vScripts,
		[4]int64{20_000_000, 20_000_000, 20_000_000, 20_000_000},
		now+600,
	), keys)
	tx4 := wire.NewMsgTx(3)
	tx4.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	tx4.AddTxIn(wire.NewTxIn(&opDesk, nil, nil))
	for i := 0; i < 4; i++ {
		tx4.AddTxOut(wire.NewTxOut(20_000_000, vScripts[i]))
	}
	tx4.AddTxOut(wire.NewTxOut(2_000_000, userScript))
	tx4.AddTxOut(wire.NewTxOut(40_000, builderScript))
	tx4.AddTxOut(wire.NewTxOut(7_960_000, deskScript))
	prev4 := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0:    {Value: 40_000_000, PkScript: bi4.pkScript},
		opDesk: {Value: 50_000_000, PkScript: deskScript},
	}}
	if err := execArkadeLeaf(t, bi4, "finalize", "finalize", emulator.PubKey(), tx4, 0, prev4, nil); err != nil {
		t.Fatalf("4-leg iron condor with credit + builder + change should succeed: %v", err)
	}

	// 4. M2 sub-dust userPayout (100 sats <= 330) MUST be rejected by script!
	biDust := compileArtifact(t, art, batchIntentArgs(
		user.PubKey(), userScript, 50_000_000, 100, 2,
		[4][]byte{vScripts[0], vScripts[1], nil, nil},
		[4]int64{50_000_000, 50_000_000, 0, 0},
		now+600,
	), keys)
	txDust := wire.NewMsgTx(3)
	txDust.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	txDust.AddTxIn(wire.NewTxIn(&opDesk, nil, nil))
	txDust.AddTxOut(wire.NewTxOut(50_000_000, vScripts[0]))
	txDust.AddTxOut(wire.NewTxOut(50_000_000, vScripts[1]))
	txDust.AddTxOut(wire.NewTxOut(100, userScript))
	prevDust := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0:    {Value: 50_000_000, PkScript: biDust.pkScript},
		opDesk: {Value: 50_000_100, PkScript: deskScript},
	}}
	if err := execArkadeLeaf(t, biDust, "finalize", "finalize", emulator.PubKey(), txDust, 0, prevDust, nil); err == nil {
		t.Fatalf("sub-dust userPayout=100 must be rejected by BatchOptionIntent")
	}

	// 5. Cancel after deadline refunds full locked deposit to userScript.
	biExp := compileArtifact(t, art, batchIntentArgs(
		user.PubKey(), userScript, 5_000_000, 0, 2,
		[4][]byte{vScripts[0], vScripts[1], nil, nil},
		[4]int64{100_000_000, 100_000_000, 0, 0},
		now-60,
	), keys)
	txCancel := wire.NewMsgTx(3)
	txCancel.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	txCancel.AddTxOut(wire.NewTxOut(5_000_000, userScript))
	prevCancel := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		op0: {Value: 5_000_000, PkScript: biExp.pkScript},
	}}
	if err := execArkadeLeaf(t, biExp, "cancel", "cancel", emulator.PubKey(), txCancel, 0, prevCancel, nil); err != nil {
		t.Fatalf("batch cancel after deadline should succeed: %v", err)
	}
	if err := execArkadeLeaf(t, biExp, "cancelAuto", "cancelCltv", emulator.PubKey(), txCancel, 0, prevCancel, nil); err != nil {
		t.Fatalf("batch cancelAuto/cancelCltv after deadline should succeed: %v", err)
	}
	if len(biExp.leafScripts["cancelCltv"]) == 0 || len(biExp.leafScripts["unilateral"]) == 0 {
		t.Fatalf("expected cancelCltv and unilateral tapleaves on BatchOptionIntent")
	}
}
