/**
 * tt.spec-avalon-rules (M1 rules, leader-rotation, E1-E9, 20-game regression, and real-module canary leak checks)
 * Verifies r.avalon-rules, r.observability, r.visibility-isolation, inv.leader-rotation,
 * inv.deterministic-adjudication, inv.gm-blind, inv.blind-ballot-box, and inv.zero-leak.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  GameEngine,
  hashSeedStep,
  type AgentTurnDriver,
  type AgentTurnRequest,
} from '../../packages/engine/src/index.ts'
import {
  AVALON_SEATS,
  AvalonGameModule,
  buildAvalonUiView,
  factionOfRole,
  MISSION_TEAM_SIZES,
  type AvalonAction,
  type AvalonRole,
  type AvalonSeatId,
  type AvalonState,
} from '../../packages/games/avalon/src/index.ts'

function makeParticipants(humanSeatId: AvalonSeatId) {
  return AVALON_SEATS.map((seatId) => ({
    seatId,
    kind: seatId === humanSeatId ? ('human' as const) : ('ai' as const),
  }))
}

function createScriptedAiDriver(
  decider: (req: AgentTurnRequest) => {
    privateThought?: string
    publicSpeech?: string
    action: AvalonAction
    rawOverride?: string
  },
): AgentTurnDriver {
  return {
    async runTurn(req) {
      const res = decider(req)
      if (res.rawOverride !== undefined) {
        return {
          rawText: res.rawOverride,
          durationMs: 2,
          usage: { inputTokens: 80, outputTokens: 20 },
        }
      }
      return {
        rawText: JSON.stringify({
          privateThought: res.privateThought ?? `THOUGHT_${req.actorId}_${req.phase}_${req.stepSeq}`,
          ...(res.publicSpeech !== undefined ? { publicSpeech: res.publicSpeech } : {}),
          action: res.action,
        }),
        durationMs: 3,
        usage: { inputTokens: 120, outputTokens: 35 },
      }
    },
  }
}

/**
 * Helper to advance one full Avalon match with both human and AI actors driven
 * deterministically while asserting inv.leader-rotation at every step.
 */
async function playFullAvalonMatch(opts: {
  engine: GameEngine
  mod: AvalonGameModule
  matchId: string
  seed: string
  humanSeatId?: AvalonSeatId
  chooseProposal?: (state: AvalonState, leader: AvalonSeatId) => AvalonSeatId[]
  chooseVote?: (state: AvalonState, voter: AvalonSeatId) => 'approve' | 'reject'
  chooseMission?: (state: AvalonState, voter: AvalonSeatId) => 'success' | 'fail'
  chooseAssassinate?: (state: AvalonState, assassin: AvalonSeatId) => AvalonSeatId
  onBeforeActorTurn?: (state: AvalonState, actor: string) => void
}) {
  const { engine, mod, matchId, seed } = opts
  const participants = AVALON_SEATS.map((seatId) => ({
    seatId,
    kind: 'ai' as const,
  }))
  const initialSnap = engine.createMatch(mod, {
    matchId,
    seed,
    ...(opts.humanSeatId ? { humanSeatId: opts.humanSeatId } : {}),
    participants,
  })
  // Update participants kind to reflect the assigned human seat for human vs AI routing
  const humanSeat = initialSnap.state.humanSeatId

  const driver = createScriptedAiDriver((req) => {
    const snap = engine.getSnapshot<AvalonState>(matchId)
    const st = snap.state
    if (req.actorId === 'gm') {
      return {
        privateThought: `GM_THOUGHT_${st.phase}_${req.stepSeq}`,
        publicSpeech: '各位玩家请准备，游戏正式开始。',
        action: { type: 'speak_only' },
      }
    }
    const seat = req.actorId as AvalonSeatId
    if (st.phase === 'TEAM_PROPOSAL') {
      const size = MISSION_TEAM_SIZES[st.questRound - 1]!
      const team = opts.chooseProposal ? opts.chooseProposal(st, seat) : AVALON_SEATS.slice(0, size)
      return {
        privateThought: `THOUGHT_PROPOSE_${seat}_R${st.questRound}`,
        publicSpeech: `第${st.questRound}轮我提议 ${team.join('、')} 出征。`,
        action: { type: 'propose_team', team },
      }
    }
    if (st.phase === 'DISCUSSION') {
      return {
        privateThought: `THOUGHT_DISCUSS_${seat}_R${st.questRound}`,
        publicSpeech: `${seat} 第${st.questRound}轮发言：支持合理验证。`,
        action: { type: 'speak_only' },
      }
    }
    if (st.phase === 'TEAM_VOTE') {
      const vote = opts.chooseVote ? opts.chooseVote(st, seat) : 'approve'
      return {
        privateThought: `THOUGHT_VOTE_${seat}_${vote}`,
        action: { type: 'vote', vote },
      }
    }
    if (st.phase === 'MISSION_EXECUTION') {
      const role = st.roles[seat]
      const card = opts.chooseMission
        ? opts.chooseMission(st, seat)
        : factionOfRole(role) === 'blue'
          ? 'success'
          : 'fail'
      return {
        privateThought: `THOUGHT_MISSION_${seat}_${card}`,
        action: { type: 'mission', card },
      }
    }
    if (st.phase === 'ASSASSINATION') {
      if (st.assassinationSubStep === 'minion_advice') {
        return {
          privateThought: `THOUGHT_MINION_ADVICE_${seat}`,
          publicSpeech: '建议关注首轮发言最稳健的蓝方座位。',
          action: { type: 'speak_only' },
        }
      }
      const blueSeats = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
      const targetSeat = opts.chooseAssassinate ? opts.chooseAssassinate(st, seat) : blueSeats[0]!
      return {
        privateThought: `THOUGHT_ASSASSINATE_${seat}_${targetSeat}`,
        publicSpeech: `我决定刺杀 ${targetSeat}。`,
        action: { type: 'assassinate', targetSeat },
      }
    }
    return { action: { type: 'speak_only' } }
  })

  let guard = 0
  while (guard++ < 300) {
    const snap = engine.getSnapshot<AvalonState>(matchId)
    if (snap.lifecycleStatus === 'COMPLETED' || snap.phase === 'GAME_OVER') break
    const legal = mod.getLegalActions(snap.state)
    const actor = legal.expectedActors[0]
    assert.ok(actor, `Expected actor in phase ${snap.phase}`)

    opts.onBeforeActorTurn?.(snap.state, actor)

    const prevPhase = snap.state.phase
    const prevLeader = snap.state.leaderIndex
    const prevRejectStreak = snap.state.rejectStreak
    const prevBlueWins = snap.state.blueWins
    const prevRedWins = snap.state.redWins

    if (actor === humanSeat) {
      const st = snap.state
      let action: AvalonAction
      let publicSpeech: string | undefined
      if (st.phase === 'TEAM_PROPOSAL') {
        const size = MISSION_TEAM_SIZES[st.questRound - 1]!
        const team = opts.chooseProposal ? opts.chooseProposal(st, humanSeat) : AVALON_SEATS.slice(0, size)
        action = { type: 'propose_team', team }
        publicSpeech = `真人队长提议 ${team.join('、')}`
      } else if (st.phase === 'DISCUSSION') {
        action = { type: 'speak_only' }
        publicSpeech = `真人 ${humanSeat} 发言`
      } else if (st.phase === 'TEAM_VOTE') {
        action = { type: 'vote', vote: opts.chooseVote ? opts.chooseVote(st, humanSeat) : 'approve' }
      } else if (st.phase === 'MISSION_EXECUTION') {
        const role = st.roles[humanSeat]
        const card = opts.chooseMission
          ? opts.chooseMission(st, humanSeat)
          : factionOfRole(role) === 'blue'
            ? 'success'
            : 'fail'
        action = { type: 'mission', card }
      } else if (st.phase === 'ASSASSINATION') {
        if (st.assassinationSubStep === 'minion_advice') {
          action = { type: 'speak_only' }
          publicSpeech = '真人爪牙建议刺杀 1 号。'
        } else {
          const blueSeats = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
          action = {
            type: 'assassinate',
            targetSeat: opts.chooseAssassinate ? opts.chooseAssassinate(st, humanSeat) : blueSeats[0]!,
          }
        }
      } else {
        action = { type: 'speak_only' }
      }
      const res = engine.submitHumanAction(matchId, mod, {
        actorId: humanSeat,
        action,
        ...(publicSpeech !== undefined ? { publicSpeech } : {}),
      })
      assert.equal(res.ok, true, `Human action failed: ${!res.ok ? JSON.stringify(res.error) : ''}`)
    } else {
      const res = await engine.runAiTurn(matchId, mod, actor, driver)
      assert.equal(res.ok, true, `AI action failed: ${!res.ok ? JSON.stringify(res.error) : ''}`)
    }

    // Direct assertion for inv.leader-rotation on every single committed step
    const after = engine.getSnapshot<AvalonState>(matchId).state
    if (prevPhase === 'TEAM_VOTE' && after.phase === 'TEAM_PROPOSAL') {
      assert.equal(after.rejectStreak, prevRejectStreak + 1)
      assert.equal(after.leaderIndex, (prevLeader + 1) % 5)
    } else if (prevPhase === 'MISSION_EXECUTION' && after.phase === 'TEAM_PROPOSAL') {
      assert.equal(after.leaderIndex, (prevLeader + 1) % 5)
      assert.ok(after.blueWins === prevBlueWins + 1 || after.redWins === prevRedWins + 1)
    } else {
      assert.equal(
        after.leaderIndex,
        prevLeader,
        `inv.leader-rotation violated on ${prevPhase} -> ${after.phase}: ${prevLeader} -> ${after.leaderIndex}`,
      )
    }
  }

  const finalSnap = engine.getSnapshot<AvalonState>(matchId)
  assert.equal(finalSnap.phase, 'GAME_OVER')
  assert.equal(finalSnap.lifecycleStatus, 'COMPLETED')
  return finalSnap
}

describe('tt.spec-avalon-rules: 5-player Avalon rules, E1-E9 & 20-game regression', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('plays full matches across all 5 human roles (merlin, loyal x2, assassin, minion) with strict role interactions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avalon-5roles-'))
    dirs.push(dir)
    const mod = new AvalonGameModule()
    const engine = new GameEngine({ dataDir: dir })

    // Determine seat for each role on a fixed seed
    const probeSnap = engine.createMatch(mod, {
      matchId: 'probe-roles',
      seed: 'fixed-role-matrix-seed',
      participants: makeParticipants('seat-1'),
    })
    const roles = probeSnap.state.roles
    const merlinSeat = AVALON_SEATS.find((s) => roles[s] === 'merlin')!
    const loyalSeats = AVALON_SEATS.filter((s) => roles[s] === 'loyal_servant')
    const assassinSeat = AVALON_SEATS.find((s) => roles[s] === 'assassin')!
    const minionSeat = AVALON_SEATS.find((s) => roles[s] === 'minion')!
    assert.equal(loyalSeats.length, 2)

    const targetHumanSeats: Array<{ label: string; seat: AvalonSeatId; role: AvalonRole }> = [
      { label: 'merlin', seat: merlinSeat, role: 'merlin' },
      { label: 'loyal_1', seat: loyalSeats[0]!, role: 'loyal_servant' },
      { label: 'loyal_2', seat: loyalSeats[1]!, role: 'loyal_servant' },
      { label: 'assassin', seat: assassinSeat, role: 'assassin' },
      { label: 'minion', seat: minionSeat, role: 'minion' },
    ]

    for (const item of targetHumanSeats) {
      const matchId = `human-role-${item.label}`
      const finalSnap = await playFullAvalonMatch({
        engine,
        mod,
        matchId,
        seed: 'fixed-role-matrix-seed',
        humanSeatId: item.seat,
        // All blue missions succeed -> enters ASSASSINATION -> assassin hits merlin!
        chooseProposal: (st) => {
          const size = MISSION_TEAM_SIZES[st.questRound - 1]!
          const blues = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
          return blues.slice(0, size)
        },
        chooseMission: () => 'success',
        chooseAssassinate: () => merlinSeat,
        onBeforeActorTurn: (st) => {
          const ui = buildAvalonUiView(engine.getUiHumanView(matchId, mod))
          assert.equal(ui.humanPlayer.seatId, item.seat)
          assert.equal(ui.humanPlayer.role, item.role)
          if (factionOfRole(item.role) === 'blue') {
            assert.deepEqual(ui.humanPlayer.allowedMissionCards, ['success'])
          } else {
            assert.deepEqual(ui.humanPlayer.allowedMissionCards, ['success', 'fail'])
          }
          if (item.role === 'assassin' && st.phase === 'ASSASSINATION' && st.assassinationSubStep === 'assassin_strike') {
            assert.equal(ui.humanPlayer.legalAssassinationTargets?.length, 3)
          }
        },
      })
      assert.equal(finalSnap.state.winner, 'red')
      assert.equal(finalSnap.state.winReason, 'assassinated_merlin')
      assert.ok(finalSnap.state.minionAdvice)
    }
  })

  it('verifies 5-round mission sizes [2,3,2,3,3], blue win on missed assassination, and red 3-win skipping assassination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avalon-branches-'))
    dirs.push(dir)
    const mod = new AvalonGameModule()
    const engine = new GameEngine({ dataDir: dir })

    // Case A: 5 rounds played (B, R, B, R, B) -> ASSASSINATION misses Merlin -> Blue wins
    const fiveRoundSnap = await playFullAvalonMatch({
      engine,
      mod,
      matchId: 'match-5rounds-blue-win',
      seed: 'seed-5rounds',
      humanSeatId: 'seat-1',
      chooseProposal: (st) => {
        const size = MISSION_TEAM_SIZES[st.questRound - 1]!
        const red = AVALON_SEATS.find((s) => factionOfRole(st.roles[s]) === 'red')!
        const blues = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
        // Rounds 2 and 4 include a red player so red wins those 2 rounds
        if (st.questRound === 2 || st.questRound === 4) {
          return [red, ...blues.slice(0, size - 1)]
        }
        return blues.slice(0, size)
      },
      chooseAssassinate: (st) => AVALON_SEATS.find((s) => st.roles[s] === 'loyal_servant')!,
    })
    assert.deepEqual(
      fiveRoundSnap.state.roundHistory.map((r) => r.teamSize),
      [2, 3, 2, 3, 3],
    )
    assert.equal(fiveRoundSnap.state.blueWins, 3)
    assert.equal(fiveRoundSnap.state.redWins, 2)
    assert.equal(fiveRoundSnap.state.winner, 'blue')
    assert.equal(fiveRoundSnap.state.winReason, 'assassination_missed')

    // Case B: Red 3 mission wins -> immediate GAME_OVER, NO assassination
    const red3Snap = await playFullAvalonMatch({
      engine,
      mod,
      matchId: 'match-red-3wins',
      seed: 'seed-red3',
      humanSeatId: 'seat-2',
      chooseProposal: (st) => {
        const size = MISSION_TEAM_SIZES[st.questRound - 1]!
        const red = AVALON_SEATS.find((s) => factionOfRole(st.roles[s]) === 'red')!
        const others = AVALON_SEATS.filter((s) => s !== red)
        return [red, ...others.slice(0, size - 1)]
      },
    })
    assert.equal(red3Snap.state.redWins, 3)
    assert.equal(red3Snap.state.winner, 'red')
    assert.equal(red3Snap.state.winReason, 'red_three_missions')
    assert.equal(red3Snap.state.assassinationResult, undefined)
  })

  it('verifies 4th consecutive rejection continues with leader rotation, while 5th rejection ends immediately in Red win', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avalon-reject5-'))
    dirs.push(dir)
    const mod = new AvalonGameModule()
    const engine = new GameEngine({ dataDir: dir })

    // Run 4 rejections then observe state, then 5th rejection
    let voteBatchCount = 0
    const matchId = 'match-reject-5'
    engine.createMatch(mod, {
      matchId,
      seed: 'seed-reject-5',
      humanSeatId: 'seat-1',
      participants: AVALON_SEATS.map((s) => ({ seatId: s, kind: 'ai' as const })),
    })
    // GM setup
    const gmDriver = createScriptedAiDriver(() => ({ action: { type: 'speak_only' }, publicSpeech: '开局' }))
    await engine.runAiTurn(matchId, mod, 'gm', gmDriver)

    const aiDriver = createScriptedAiDriver((req) => {
      const st = engine.getSnapshot<AvalonState>(matchId).state
      if (st.phase === 'TEAM_PROPOSAL') {
        return { action: { type: 'propose_team', team: ['seat-1', 'seat-2'] }, publicSpeech: '提议' }
      }
      if (st.phase === 'DISCUSSION') {
        return { action: { type: 'speak_only' }, publicSpeech: '发言' }
      }
      return {
        // 2 approve, 3 reject -> rejected!
        action: { type: 'vote', vote: req.actorId === 'seat-1' || req.actorId === 'seat-2' ? 'approve' : 'reject' },
      }
    })

    for (let attempt = 1; attempt <= 5; attempt++) {
      const beforeAttempt = engine.getSnapshot<AvalonState>(matchId).state
      const leader = AVALON_SEATS[beforeAttempt.leaderIndex]!
      assert.equal(leader, AVALON_SEATS[(attempt - 1) % 5])

      assert.equal((await engine.runAiTurn(matchId, mod, leader, aiDriver)).ok, true)
      for (const speaker of engine.getSnapshot<AvalonState>(matchId).state.discussionOrder) {
        assert.equal((await engine.runAiTurn(matchId, mod, speaker, aiDriver)).ok, true)
      }
      voteBatchCount += 1
      for (const voter of AVALON_SEATS) {
        assert.equal((await engine.runAiTurn(matchId, mod, voter, aiDriver)).ok, true)
      }

      const afterVote = engine.getSnapshot<AvalonState>(matchId)
      if (attempt < 5) {
        assert.equal(afterVote.phase, 'TEAM_PROPOSAL')
        assert.equal(afterVote.state.questRound, 1)
        assert.equal(afterVote.state.rejectStreak, attempt)
        assert.equal(afterVote.state.leaderIndex, attempt % 5)
      } else {
        assert.equal(afterVote.phase, 'GAME_OVER')
        assert.equal(afterVote.state.rejectStreak, 5)
        assert.equal(afterVote.state.winner, 'red')
        assert.equal(afterVote.state.winReason, 'five_consecutive_rejections')
        assert.equal(afterVote.state.leaderIndex, 4) // Unchanged on 5th reject -> GAME_OVER
      }
    }
    assert.equal(voteBatchCount, 5)
  })

  it('covers E1-E9 exception branches: human reject/resubmit vs AI retries, seed+stepSeq fallback, 300-char cap, E8 reload, and E9 pause->abort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avalon-e1-e9-'))
    dirs.push(dir)
    const mod = new AvalonGameModule()
    const engine = new GameEngine({
      dataDir: dir,
      defaultAgentTimeoutMs: 40,
      retryBackoffMs: 1,
    })

    // Setup match where seat-1 is human AND merlin, seat-2..5 are AI
    const probe = mod.setup({ matchId: 'p', seed: 'seed-e-matrix', participants: makeParticipants('seat-1') })
    const humanSeat = AVALON_SEATS.find((s) => probe.state.roles[s] === 'merlin')!
    const minionSeat = AVALON_SEATS.find((s) => probe.state.roles[s] === 'minion')!

    const matchId = 'match-e1-e9'
    engine.createMatch(mod, {
      matchId,
      seed: 'seed-e-matrix',
      humanSeatId: humanSeat,
      participants: makeParticipants(humanSeat),
      options: { skipSetupGm: true },
    })

    // E1 (human vs AI): First, seat-1 is initial leader. If humanSeat !== 'seat-1', test AI E1 deterministic fallback!
    // Let's test BOTH:
    // Create a quick separate match where human IS seat-1 for human E1/E6, and keep match-e1-e9 for full AI/human E2-E9!
    const humanLeaderMatch = 'match-human-e1'
    engine.createMatch(mod, {
      matchId: humanLeaderMatch,
      seed: 'seed-human-e1',
      humanSeatId: 'seat-1',
      participants: makeParticipants('seat-1'),
      options: { skipSetupGm: true },
    })
    // E1 human invalid proposals: wrong length, duplicate, invalid id -> all rejected WITHOUT locking!
    const e1WrongLen = engine.submitHumanAction(humanLeaderMatch, mod, {
      actorId: 'seat-1',
      action: { type: 'propose_team', team: ['seat-1'] },
    })
    assert.equal(e1WrongLen.ok, false)
    if (!e1WrongLen.ok) assert.equal(e1WrongLen.error.code, 'ERR_INVALID_PROPOSAL')

    const e1Dup = engine.submitHumanAction(humanLeaderMatch, mod, {
      actorId: 'seat-1',
      action: { type: 'propose_team', team: ['seat-1', 'seat-1'] },
    })
    assert.equal(e1Dup.ok, false)

    const e1BadSeat = engine.submitHumanAction(humanLeaderMatch, mod, {
      actorId: 'seat-1',
      action: { type: 'propose_team', team: ['seat-1', 'seat-99' as AvalonSeatId] },
    })
    assert.equal(e1BadSeat.ok, false)

    // E6 human speech > 300 chars -> truncated to 300 code points on valid resubmit
    const e1HumanOk = engine.submitHumanAction(humanLeaderMatch, mod, {
      actorId: 'seat-1',
      action: { type: 'propose_team', team: ['seat-1', 'seat-2'] },
      publicSpeech: '人'.repeat(340),
    })
    assert.equal(e1HumanOk.ok, true)
    if (e1HumanOk.ok) {
      const ev = e1HumanOk.committedEvents.find((e) => e.type === 'team_proposed')
      assert.equal(Array.from(String(ev?.payload.publicSpeech ?? '')).length, 300)
    }

    // Now test AI E1 (2 retries -> deterministic hash(seed, stepSeq) fallback) + verify repeatable fallback across identical seed
    if (humanSeat !== 'seat-1') {
      let e1AiAttempts = 0
      const badProposalDriver = createScriptedAiDriver(() => {
        e1AiAttempts += 1
        return { action: { type: 'propose_team', team: ['seat-1', 'seat-1'] }, publicSpeech: '重复座位' }
      })
      const stepSeqBefore = engine.getSnapshot(matchId).stepSeq
      const e1Res = await engine.runAiTurn(matchId, mod, 'seat-1', badProposalDriver)
      assert.equal(e1AiAttempts, 3) // 1 initial + 2 retries
      assert.equal(e1Res.ok, true)
      if (e1Res.ok) {
        assert.equal(e1Res.usedFallback, true)
        const expectedIdx = hashSeedStep('seed-e-matrix', stepSeqBefore, 'avalon_proposal')
        assert.ok(expectedIdx >= 0)
        assert.equal(e1Res.snapshot.state.proposedTeam.length, 2)
        assert.equal(new Set(e1Res.snapshot.state.proposedTeam).size, 2)
      }
    } else {
      assert.equal(
        engine.submitHumanAction(matchId, mod, {
          actorId: humanSeat,
          action: { type: 'propose_team', team: [humanSeat, minionSeat] },
          publicSpeech: '提议出征',
        }).ok,
        true,
      )
    }

    // E3 + E6 in DISCUSSION:
    // Ensure proposedTeam has humanSeat (merlin) for E2 test next; if AI fallback didn't include humanSeat, that's ok, we check E2 on another round or force team when human leads!
    // In DISCUSSION: test AI E3 (non-JSON 3 times -> safe fallback "本轮我先保留意见，继续观察") + AI >300 char speech truncation
    const discussOrder = engine.getSnapshot<AvalonState>(matchId).state.discussionOrder
    for (let i = 0; i < discussOrder.length; i++) {
      const speaker = discussOrder[i]!
      if (speaker === humanSeat) {
        assert.equal(
          engine.submitHumanAction(matchId, mod, {
            actorId: humanSeat,
            action: { type: 'speak_only' },
            publicSpeech: '真人发言测试',
          }).ok,
          true,
        )
      } else if (i === 1) {
        // Test E3 bad JSON 3 attempts -> safe speech fallback (fallback count #1 for speaker, table=2 if E1 fell back)
        let attempts = 0
        const r = await engine.runAiTurn(matchId, mod, speaker, {
          async runTurn() {
            attempts += 1
            return { rawText: 'NOT_JSON{{{', durationMs: 1 }
          },
        })
        assert.equal(attempts, 3)
        assert.equal(r.ok, true)
        if (r.ok) {
          const ev = r.committedEvents.find((e) => e.type === 'public_speech')
          assert.equal(ev?.payload.publicSpeech, '本轮我先保留意见，继续观察')
        }
      } else {
        const r = await engine.runAiTurn(
          matchId,
          mod,
          speaker,
          createScriptedAiDriver(() => ({
            action: { type: 'speak_only' },
            publicSpeech: '智'.repeat(350),
          })),
        )
        assert.equal(r.ok, true)
        if (r.ok) {
          const ev = r.committedEvents.find((e) => e.type === 'public_speech')
          assert.equal(Array.from(String(ev?.payload.publicSpeech ?? '')).length, 300)
        }
      }
    }

    // E4 (human abstain / invalid vote rejected) & E8 (reload mid-vote + duplicate rejected)
    const e4BadHuman = engine.submitHumanAction(matchId, mod, {
      actorId: humanSeat,
      action: { type: 'vote', vote: 'abstain' as 'approve' },
    })
    assert.equal(e4BadHuman.ok, false)

    assert.equal(
      engine.submitHumanAction(matchId, mod, {
        actorId: humanSeat,
        action: { type: 'vote', vote: 'approve' },
      }).ok,
      true,
    )
    const dupHuman = engine.submitHumanAction(matchId, mod, {
      actorId: humanSeat,
      action: { type: 'vote', vote: 'reject' },
    })
    assert.equal(dupHuman.ok, false)
    if (!dupHuman.ok) assert.equal(dupHuman.error.code, 'ERR_DUPLICATE_SUBMISSION')

    // Reload from disk mid-vote
    const reloaded = new GameEngine({ dataDir: dir, defaultAgentTimeoutMs: 40, retryBackoffMs: 1 })
    assert.ok(reloaded.loadMatch(matchId))
    const dupReloaded = reloaded.submitHumanAction(matchId, mod, {
      actorId: humanSeat,
      action: { type: 'vote', vote: 'approve' },
    })
    assert.equal(dupReloaded.ok, false)
    if (!dupReloaded.ok) assert.equal(dupReloaded.error.code, 'ERR_DUPLICATE_SUBMISSION')

    // Test E2 (human blue fail rejected + AI blue fail max 1 retry -> forced success) on a clean match
    const e2Match = 'match-e2-blue'
    engine.createMatch(mod, {
      matchId: e2Match,
      seed: 'seed-e2',
      humanSeatId: 'seat-1',
      participants: makeParticipants('seat-1'),
      options: { skipSetupGm: true },
    })
    const e2Roles = engine.getSnapshot<AvalonState>(e2Match).state.roles
    const e2BlueHuman = AVALON_SEATS.find((s) => factionOfRole(e2Roles[s]) === 'blue')!
    const e2BlueAi = AVALON_SEATS.find((s) => s !== e2BlueHuman && factionOfRole(e2Roles[s]) === 'blue')!
    // Re-create with e2BlueHuman as humanSeatId and proposedTeam = [e2BlueHuman, e2BlueAi]
    const e2MatchId = 'match-e2-exact'
    engine.createMatch(mod, {
      matchId: e2MatchId,
      seed: 'seed-e2',
      humanSeatId: e2BlueHuman,
      participants: makeParticipants(e2BlueHuman),
      options: { skipSetupGm: true },
    })
    const okDriver = createScriptedAiDriver(() => {
      const st = engine.getSnapshot<AvalonState>(e2MatchId).state
      if (st.phase === 'TEAM_PROPOSAL') return { action: { type: 'propose_team', team: [e2BlueHuman, e2BlueAi] }, publicSpeech: '提议两蓝' }
      if (st.phase === 'DISCUSSION') return { action: { type: 'speak_only' }, publicSpeech: '讨论' }
      if (st.phase === 'TEAM_VOTE') return { action: { type: 'vote', vote: 'approve' } }
      return { action: { type: 'speak_only' } }
    })
    if (e2BlueHuman === 'seat-1') {
      engine.submitHumanAction(e2MatchId, mod, { actorId: e2BlueHuman, action: { type: 'propose_team', team: [e2BlueHuman, e2BlueAi] }, publicSpeech: '提议' })
    } else {
      await engine.runAiTurn(e2MatchId, mod, 'seat-1', okDriver)
    }
    for (const s of engine.getSnapshot<AvalonState>(e2MatchId).state.discussionOrder) {
      if (s === e2BlueHuman) engine.submitHumanAction(e2MatchId, mod, { actorId: s, action: { type: 'speak_only' }, publicSpeech: '过' })
      else await engine.runAiTurn(e2MatchId, mod, s, okDriver)
    }
    for (const s of AVALON_SEATS) {
      if (s === e2BlueHuman) engine.submitHumanAction(e2MatchId, mod, { actorId: s, action: { type: 'vote', vote: 'approve' } })
      else await engine.runAiTurn(e2MatchId, mod, s, okDriver)
    }
    assert.equal(engine.getSnapshot<AvalonState>(e2MatchId).phase, 'MISSION_EXECUTION')

    // Human blue fail -> ERR_GOOD_CANNOT_FAIL, no silent overwrite, allows resubmit
    const humanBlueFail = engine.submitHumanAction(e2MatchId, mod, {
      actorId: e2BlueHuman,
      action: { type: 'mission', card: 'fail' },
    })
    assert.equal(humanBlueFail.ok, false)
    if (!humanBlueFail.ok) assert.equal(humanBlueFail.error.code, 'ERR_GOOD_CANNOT_FAIL')
    assert.equal(
      engine.submitHumanAction(e2MatchId, mod, {
        actorId: e2BlueHuman,
        action: { type: 'mission', card: 'success' },
      }).ok,
      true,
    )

    // AI blue fail -> retries at most 1 time (2 attempts total), then forces 'success' fallback!
    let aiBlueAttempts = 0
    const aiBlueFailRes = await engine.runAiTurn(
      e2MatchId,
      mod,
      e2BlueAi,
      createScriptedAiDriver(() => {
        aiBlueAttempts += 1
        return { action: { type: 'mission', card: 'fail' } }
      }),
    )
    assert.equal(aiBlueAttempts, 2) // 1 initial + 1 retry per E2
    assert.equal(aiBlueFailRes.ok, true)
    if (aiBlueFailRes.ok) {
      assert.equal(aiBlueFailRes.usedFallback, true)
      assert.equal(aiBlueFailRes.snapshot.state.roundHistory[0]?.failCount, 0)
      assert.equal(aiBlueFailRes.snapshot.state.roundHistory[0]?.winner, 'blue')
    }

    // E5 timeout + E7 illegal assassination target + E9 PAUSED_TECH_ERROR -> 3 resumes -> ABORTED_TECH_ERROR
    // Create a match where human is loyal and reach ASSASSINATION, then test human vs AI assassin E7 & E9!
    const e7Match = 'match-e7-e9'
    const e7Probe = mod.setup({ matchId: 'p7', seed: 'seed-e7', participants: makeParticipants('seat-1') })
    const e7Roles = e7Probe.state.roles
    const e7Assassin = AVALON_SEATS.find((s) => e7Roles[s] === 'assassin')!
    const e7Minion = AVALON_SEATS.find((s) => e7Roles[s] === 'minion')!
    const e7Human = AVALON_SEATS.find((s) => e7Roles[s] === 'loyal_servant')!

    // Drive up to ASSASSINATION
    const e7Driver = createScriptedAiDriver((req) => {
      const st = engine.getSnapshot<AvalonState>(req.matchId).state
      if (req.actorId === 'gm') return { action: { type: 'speak_only' }, publicSpeech: '开局' }
      if (st.phase === 'TEAM_PROPOSAL') {
        const size = MISSION_TEAM_SIZES[st.questRound - 1]!
        const blues = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
        return { action: { type: 'propose_team', team: blues.slice(0, size) }, publicSpeech: '出征' }
      }
      if (st.phase === 'DISCUSSION') return { action: { type: 'speak_only' }, publicSpeech: '支持' }
      if (st.phase === 'TEAM_VOTE') return { action: { type: 'vote', vote: 'approve' } }
      if (st.phase === 'MISSION_EXECUTION') return { action: { type: 'mission', card: 'success' } }
      return { action: { type: 'speak_only' }, publicSpeech: '爪牙建议' }
    })

    engine.createMatch(mod, {
      matchId: e7Match,
      seed: 'seed-e7',
      humanSeatId: e7Human,
      participants: makeParticipants(e7Human),
    })
    let stepGuard = 0
    while (stepGuard++ < 150) {
      const snap = engine.getSnapshot<AvalonState>(e7Match)
      if (snap.phase === 'ASSASSINATION' && snap.state.assassinationSubStep === 'assassin_strike') break
      const actor = mod.getLegalActions(snap.state).expectedActors[0]!
      if (actor === e7Human) {
        const st = snap.state
        let action: AvalonAction
        let publicSpeech: string | undefined
        if (st.phase === 'TEAM_PROPOSAL') {
          const size = MISSION_TEAM_SIZES[st.questRound - 1]!
          const blues = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
          action = { type: 'propose_team', team: blues.slice(0, size) }
          publicSpeech = '提议'
        } else if (st.phase === 'DISCUSSION') {
          action = { type: 'speak_only' }
          publicSpeech = '讨论'
        } else if (st.phase === 'TEAM_VOTE') {
          action = { type: 'vote', vote: 'approve' }
        } else {
          action = { type: 'mission', card: 'success' }
        }
        assert.equal(engine.submitHumanAction(e7Match, mod, { actorId: actor, action, ...(publicSpeech ? { publicSpeech } : {}) }).ok, true)
      } else {
        assert.equal((await engine.runAiTurn(e7Match, mod, actor, e7Driver)).ok, true)
      }
    }
    assert.equal(engine.getSnapshot<AvalonState>(e7Match).phase, 'ASSASSINATION')
    assert.equal(engine.getSnapshot<AvalonState>(e7Match).state.assassinationSubStep, 'assassin_strike')

    // E7 AI assassin tries targeting Minion (red teammate) 3 times -> MUST trigger PAUSED_TECH_ERROR (NEVER auto-pick a seat!)
    let e7Attempts = 0
    const prePauseSeq = engine.getSnapshot(e7Match).lastCommittedSeq
    const e7Paused = await engine.runAiTurn(
      e7Match,
      mod,
      e7Assassin,
      createScriptedAiDriver(() => {
        e7Attempts += 1
        return { action: { type: 'assassinate', targetSeat: e7Minion }, publicSpeech: '刺杀队友' }
      }),
    )
    assert.equal(e7Attempts, 3) // 1 initial + 2 retries
    assert.equal(e7Paused.ok, false)
    if (!e7Paused.ok) {
      assert.equal(e7Paused.pausedOrAborted, 'PAUSED_TECH_ERROR')
      assert.equal(e7Paused.snapshot.lastCommittedSeq, prePauseSeq)
      assert.equal(e7Paused.snapshot.phase, 'ASSASSINATION')
    }

    // Resume 3 times with E5 timeout on assassin, 4th trigger -> ABORTED_TECH_ERROR!
    const timeoutDriver: AgentTurnDriver = {
      async runTurn() {
        await new Promise((r) => setTimeout(r, 120))
        return { rawText: '{}', durationMs: 120 }
      },
    }
    for (let r = 1; r <= 3; r++) {
      const res = engine.resumeFromTechError(e7Match, 'retry')
      assert.equal(res.ok, true)
      if (res.ok) assert.equal(res.snapshot.techResumeCount, r)

      const failAgain = await engine.runAiTurn(e7Match, mod, e7Assassin, timeoutDriver)
      assert.equal(failAgain.ok, false)
      if (!failAgain.ok) {
        if (r < 3) {
          assert.equal(failAgain.pausedOrAborted, 'PAUSED_TECH_ERROR')
        } else {
          assert.equal(failAgain.pausedOrAborted, 'ABORTED_TECH_ERROR')
          assert.equal(failAgain.snapshot.victory?.outcome, 'aborted_technical')
          assert.equal(failAgain.snapshot.victory?.winner, 'none')
        }
      }
    }

    // Also verify human assassin E7 rejects red target without locking idempotency
    const e7HumanMatch = 'match-e7-human-assassin'
    engine.createMatch(mod, {
      matchId: e7HumanMatch,
      seed: 'seed-e7',
      humanSeatId: e7Assassin,
      participants: makeParticipants(e7Assassin),
    })
    let g2 = 0
    while (g2++ < 150) {
      const snap = engine.getSnapshot<AvalonState>(e7HumanMatch)
      if (snap.phase === 'ASSASSINATION' && snap.state.assassinationSubStep === 'assassin_strike') break
      const actor = mod.getLegalActions(snap.state).expectedActors[0]!
      if (actor === e7Assassin) {
        const st = snap.state
        let action: AvalonAction
        let publicSpeech: string | undefined
        if (st.phase === 'TEAM_PROPOSAL') {
          const size = MISSION_TEAM_SIZES[st.questRound - 1]!
          const blues = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
          action = { type: 'propose_team', team: blues.slice(0, size) }
          publicSpeech = '提议'
        } else if (st.phase === 'DISCUSSION') {
          action = { type: 'speak_only' }
          publicSpeech = '讨论'
        } else if (st.phase === 'TEAM_VOTE') {
          action = { type: 'vote', vote: 'approve' }
        } else {
          action = { type: 'mission', card: 'success' }
        }
        assert.equal(engine.submitHumanAction(e7HumanMatch, mod, { actorId: actor, action, ...(publicSpeech ? { publicSpeech } : {}) }).ok, true)
      } else {
        const res = await engine.runAiTurn(e7HumanMatch, mod, actor, e7Driver)
        assert.equal(res.ok, true)
      }
    }
    const illegalHumanAssassinate = engine.submitHumanAction(e7HumanMatch, mod, {
      actorId: e7Assassin,
      action: { type: 'assassinate', targetSeat: e7Minion },
    })
    assert.equal(illegalHumanAssassinate.ok, false)
    if (!illegalHumanAssassinate.ok) assert.equal(illegalHumanAssassinate.error.code, 'ERR_INVALID_TARGET')

    const validHumanAssassinate = engine.submitHumanAction(e7HumanMatch, mod, {
      actorId: e7Assassin,
      action: { type: 'assassinate', targetSeat: e7Human },
    })
    assert.equal(validHumanAssassinate.ok, true)
    assert.equal(engine.getSnapshot<AvalonState>(e7HumanMatch).state.winner, 'blue')

    // Verify single-seat fallback >= 2 triggers PAUSED_TECH_ERROR in AvalonGameModule
    const e9SeatMatch = 'match-e9-seat-limit'
    engine.createMatch(mod, {
      matchId: e9SeatMatch,
      seed: 'seed-e9-seat',
      humanSeatId: 'seat-2',
      participants: makeParticipants('seat-2'),
      options: { skipSetupGm: true },
    })
    const badSchema = { async runTurn() { return { rawText: 'bad', durationMs: 1 } } }
    // First fallback for seat-1 (TEAM_PROPOSAL) -> succeeds via deterministic seed+stepSeq fallback
    const fb1 = await engine.runAiTurn(e9SeatMatch, mod, 'seat-1', badSchema)
    assert.equal(fb1.ok, true)
    if (fb1.ok) assert.equal(fb1.snapshot.windowFallbackBySeat['seat-1'], 1)
    // Second fallback for seat-1 (DISCUSSION) -> hits seat limit (2) -> PAUSED_TECH_ERROR without committing!
    const fb2 = await engine.runAiTurn(e9SeatMatch, mod, 'seat-1', badSchema)
    assert.equal(fb2.ok, false)
    if (!fb2.ok) {
      assert.equal(fb2.pausedOrAborted, 'PAUSED_TECH_ERROR')
      assert.equal(fb2.snapshot.pausedContext?.failedActorId, 'seat-1')
    }
  })

  it('runs 20 automated matches across diverse seeds with zero rule errors, full observability audits, and real-module zero-leakage checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avalon-20games-'))
    dirs.push(dir)
    const mod = new AvalonGameModule()
    const engine = new GameEngine({ dataDir: dir })

    for (let i = 1; i <= 20; i++) {
      const seed = `avalon-regression-seed-${i}`
      const matchId = `reg-${i}`
      const finalSnap = await playFullAvalonMatch({
        engine,
        mod,
        matchId,
        seed,
        chooseProposal: (st) => {
          const size = MISSION_TEAM_SIZES[st.questRound - 1]!
          const offset = (st.leaderIndex + i) % 5
          return Array.from({ length: size }, (_, k) => AVALON_SEATS[(offset + k) % 5]!)
        },
        chooseVote: (st, voter) => {
          // Mix approvals and rejections deterministically across seeds
          const h = hashSeedStep(seed, st.questRound * 10 + st.rejectStreak, voter)
          if (i % 5 === 0 && st.rejectStreak < 4) return 'reject'
          return h % 4 === 0 ? 'reject' : 'approve'
        },
        chooseMission: (st, voter) => {
          const role = st.roles[voter]
          if (factionOfRole(role) === 'blue') return 'success'
          return (i + st.questRound) % 2 === 0 ? 'fail' : 'success'
        },
        chooseAssassinate: (st) => {
          const blues = AVALON_SEATS.filter((s) => factionOfRole(st.roles[s]) === 'blue')
          return blues[i % blues.length]!
        },
        onBeforeActorTurn: (st) => {
          // Real AvalonGameModule zero-leakage & GM-blind assertions before GAME_OVER:
          const gmView = JSON.stringify(engine.getActorView(matchId, mod, 'gm'))
          assert.equal(gmView.includes('"merlin"'), false)
          assert.equal(gmView.includes('"assassin"'), false)
          assert.equal(gmView.includes('"minion"'), false)
          assert.equal(gmView.includes('"loyal_servant"'), false)

          const uiRaw = engine.getUiHumanView(matchId, mod)
          const uiText = JSON.stringify(uiRaw)
          // ui_human NEVER sees any AI privateThought before GAME_OVER
          assert.equal(uiText.includes('THOUGHT_'), false)
          // ui_human NEVER sees other seats' role strings inside roleMatrix before GAME_OVER
          for (const s of AVALON_SEATS) {
            if (s !== st.humanSeatId) {
              assert.equal(s in uiRaw.snapshot.roleMatrix.seatRoles, false)
            }
          }

          if (st.phase === 'TEAM_VOTE') {
            const box = engine.readBallotBox(matchId, `team_vote_r${st.questRound}_b${st.voteBatchSeq}`, 'gm')
            assert.equal(box.ok, false)
            if (!box.ok) assert.equal(box.error.code, 'ERR_BALLOT_SEALED')
          }
          if (st.phase === 'MISSION_EXECUTION') {
            const box = engine.readBallotBox(matchId, `mission_r${st.questRound}_b${st.voteBatchSeq}`, 'ui_human')
            assert.equal(box.ok, false)
            if (!box.ok) assert.equal(box.error.code, 'ERR_BALLOT_SEALED')
          }
        },
      })

      assert.ok(finalSnap.state.winner === 'blue' || finalSnap.state.winner === 'red')
      // Verify ui_human at GAME_OVER still contains ZERO AI privateThought
      const uiEnd = buildAvalonUiView(engine.getUiHumanView(matchId, mod))
      assert.equal(JSON.stringify(uiEnd).includes('THOUGHT_'), false)
      assert.ok(uiEnd.gameOver?.revealedRoles)

      // Verify observability audit entries (r.observability)
      const audits = engine.getAuditLog(matchId)
      assert.ok(audits.some((a) => a.kind === 'state_transition'))
      assert.ok(audits.some((a) => a.kind === 'agent_turn' && typeof a.durationMs === 'number' && a.usage && a.inputSnapshot))
    }
  })
})
