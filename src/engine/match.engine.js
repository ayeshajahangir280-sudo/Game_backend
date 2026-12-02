import { BadRequestException, ConflictException, NotFoundException } from '../errors.js';
import { randomUUID } from 'crypto';
export const RUN_CODES = [
    '0',
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '8',
    '9',
    '10',
    '11',
];
export const EXTRA_CODES = [
    { code: 'W', label: 'Wide' },
    { code: 'N', label: 'No Ball' },
    { code: 'LS', label: 'Legside Wide' },
    { code: 'V', label: 'Line Touch No Ball' },
];
export const DISMISSAL_CODES = [
    { code: 'C', label: 'Caught', ask: true },
    { code: 'B', label: 'Bowled', ask: false },
    { code: 'S', label: 'Stumped', ask: false },
    { code: 'R', label: 'Run Out', ask: true },
    { code: 'M', label: 'Mankad', ask: false },
    { code: 'H', label: 'Hit Wicket', ask: false },
    { code: 'T', label: 'Third Ball', ask: true },
    { code: 'D', label: 'Deliberate Padding', ask: false },
];
export const DEFAULT_RULES = {
    ballsPerOver: 6,
    extraValue: 2,
    dismissalPenalty: -5,
    extraConsumesBall: false,
    askExtraRuns: true,
    matchOversRequired: 35,
};
export function uid() {
    return randomUUID();
}
export function normalizeShortName(name) {
    const short = name
        .trim()
        .split(/\s+/)
        .map((word) => word[0])
        .join('')
        .slice(0, 3)
        .toUpperCase();
    return short || name.trim().slice(0, 3).toUpperCase();
}
export function battingTeamFromToss(tossWinner, decision) {
    if (decision === 'bat')
        return tossWinner;
    return (tossWinner === 0 ? 1 : 0);
}
export function newInnings(battingTeam) {
    return {
        battingTeam,
        balls: [],
        skin: 0,
        over: 0,
        legalBalls: 0,
        strikerId: '',
        nonStrikerId: '',
        bowlerId: '',
        completedBatters: [],
        skinTotals: [],
        closed: false,
    };
}
export function createMatchState(input) {
    const battingIdx = battingTeamFromToss(input.tossWinner, input.tossDecision);
    return {
        id: input.id,
        sport: input.sport ?? 'Indoor Cricket',
        teams: input.teams,
        skins: input.skins,
        oversPerSkin: input.oversPerSkin,
        oversPerPlayer: input.oversPerPlayer,
        timerMinutes: input.timerMinutes,
        tossWinner: input.tossWinner,
        tossDecision: input.tossDecision,
        rules: { ...DEFAULT_RULES, ...input.rules },
        innings: [newInnings(battingIdx)],
        current: 0,
        stage: 'openers',
        timerRemaining: input.timerMinutes * 60,
        timerRunning: false,
        lastEvent: null,
        createdAt: Date.now(),
    };
}
export function describe(code, extra) {
    if (code === 'REBALL')
        return 'Extra Ball';
    if (RUN_CODES.includes(code)) {
        const names = [
            'Dot',
            'One Run',
            'Two Runs',
            'Three Runs',
            'Four Runs',
            'Five Runs',
            'Six Runs',
            'Seven Runs',
            'Eight Runs',
            'Nine Runs',
            'Ten Runs',
            'Eleven Runs',
        ];
        return names[Number(code)] ?? code;
    }
    const extraCode = EXTRA_CODES.find((item) => item.code === code);
    if (extraCode)
        return extra > 0 ? `${extraCode.label} +${extra}` : extraCode.label;
    const dismissal = DISMISSAL_CODES.find((item) => item.code === code);
    return dismissal ? dismissal.label : code;
}
/**
 * Legal balls CHARGED to each bowler. An Extra Ball is a free extra delivery for the over (see
 * currentBallsLeft), so each Extra Ball marker removes one legal delivery from that bowler's count
 * for that over. A bowler who delivers 7 balls in one over because of one Extra Ball is charged
 * 6 balls (1.0 over), not 1.1.
 *
 * DISPLAY / STATISTICS ONLY (statsFor). bowlerOversUsed - which enforces the overs-per-player
 * limit when choosing the next bowler - deliberately keeps its original counting.
 */
export function chargedLegalBalls(innings) {
    const legal = {};
    const free = {};
    for (const ball of innings.balls) {
        const key = `${ball.bowlerId}|${ball.skin}-${ball.over}`;
        if (ball.code === 'REBALL')
            free[key] = (free[key] ?? 0) + 1;
        else if (ball.legal)
            legal[key] = (legal[key] ?? 0) + 1;
    }
    const charged = {};
    for (const [key, count] of Object.entries(legal)) {
        const bowlerId = key.slice(0, key.lastIndexOf('|'));
        charged[bowlerId] = (charged[bowlerId] ?? 0) + Math.max(0, count - (free[key] ?? 0));
    }
    return charged;
}
export function statsFor(innings, rules) {
    const bat = {};
    const bowl = {};
    const skinTotals = [];
    const overTotals = {};
    let total = 0;
    for (const ball of innings.balls) {
        total += ball.value;
        skinTotals[ball.skin] = (skinTotals[ball.skin] ?? 0) + ball.value;
        const key = `${ball.skin}-${ball.over}`;
        overTotals[key] = (overTotals[key] ?? 0) + ball.value;
        const batter = (bat[ball.strikerId] ??= {
            runs: 0,
            balls: 0,
            dismissals: 0,
        });
        const bowler = (bowl[ball.bowlerId] ??= {
            balls: 0,
            legalBalls: 0,
            conceded: 0,
            wickets: 0,
            overs: 0,
        });
        if (ball.kind === 'reball')
            continue;
        if (ball.kind === 'run') {
            batter.runs += ball.value;
            batter.balls += 1;
        }
        else if (ball.kind === 'dismissal') {
            batter.runs += ball.value;
            batter.dismissals += 1;
            batter.balls += ball.legal ? 1 : 0;
            bowler.wickets += 1;
        }
        else if (ball.kind === 'extra') {
            batter.runs += ball.value;
            batter.balls += ball.legal ? 1 : 0;
        }
        bowler.conceded += ball.value;
        bowler.balls += 1;
    }
    const charged = chargedLegalBalls(innings);
    for (const [bowlerId, bowler] of Object.entries(bowl)) {
        bowler.legalBalls = charged[bowlerId] ?? 0;
        bowler.overs = bowler.legalBalls / rules.ballsPerOver;
    }
    return { bat, bowl, skinTotals, overTotals, total };
}
export function bowlerOversUsed(innings, rules, bowlerId) {
    const legal = innings.balls.filter((ball) => ball.bowlerId === bowlerId && ball.legal).length;
    return legal / rules.ballsPerOver;
}
export function completedLegalBalls(match) {
    return match.innings.reduce((sum, innings) => sum + innings.balls.filter((ball) => ball.legal).length, 0);
}
export function completedLegalOvers(match) {
    return completedLegalBalls(match) / match.rules.ballsPerOver;
}
export function inningsTotal(innings) {
    return innings.balls.reduce((sum, ball) => sum + ball.value, 0);
}
export function currentBallsLeft(innings, rules) {
    const ballsThisOver = innings.balls.filter((ball) => ball.skin === innings.skin && ball.over === innings.over);
    // An Extra Ball adds one scoring delivery to this over's allocation only;
    // the marker itself is not a delivery.
    const extraBalls = ballsThisOver.filter((ball) => ball.code === 'REBALL').length;
    const deliveries = ballsThisOver.filter((ball) => ball.code !== 'REBALL').length;
    return Math.max(0, rules.ballsPerOver + extraBalls - deliveries);
}
export function isOverComplete(innings, rules) {
    return currentBallsLeft(innings, rules) === 0;
}
export function isLastOverOfSkin(match, innings) {
    return innings.over === match.oversPerSkin - 1;
}
export function isSkinComplete(match, innings) {
    return isOverComplete(innings, match.rules) && isLastOverOfSkin(match, innings);
}
export function isInningsComplete(match, innings) {
    return isSkinComplete(match, innings) && innings.skin === match.skins - 1;
}
export function isMatchOversRequirementMet(match) {
    return completedLegalOvers(match) >= matchOversRequired(match);
}
export function skinsWon(match) {
    const out = [0, 0];
    const first = match.innings[0];
    const second = match.innings[1];
    if (!first || !second)
        return out;
    const firstSkins = statsFor(first, match.rules).skinTotals;
    const secondSkins = statsFor(second, match.rules).skinTotals;
    for (let i = 0; i < match.skins; i += 1) {
        const x = firstSkins[i] ?? 0;
        const y = secondSkins[i] ?? 0;
        if (x === y)
            continue;
        const winner = x > y ? first.battingTeam : second.battingTeam;
        out[winner] += 1;
    }
    return out;
}
export function resultText(match) {
    if (match.innings.length < 2)
        return 'In progress';
    const first = match.innings[0];
    const second = match.innings[1];
    if (!first || !second)
        return 'In progress';
    const firstTotal = inningsTotal(first);
    const secondTotal = inningsTotal(second);
    const firstName = match.teams[first.battingTeam].name;
    const secondName = match.teams[second.battingTeam].name;
    if (firstTotal === secondTotal)
        return `Match Tied - ${firstTotal} runs each`;
    return firstTotal > secondTotal
        ? `${firstName} won by ${firstTotal - secondTotal} runs`
        : `${secondName} won by ${secondTotal - firstTotal} runs`;
}
export function startInningsPlayers(match, selection) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    const battingTeam = next.teams[innings.battingTeam];
    const bowlingTeam = next.teams[innings.battingTeam === 0 ? 1 : 0];
    if (next.stage !== 'openers' && next.stage !== 'innings-break') {
        throw new ConflictException('Opening players can only be selected before an innings starts.');
    }
    if (selection.strikerId === selection.nonStrikerId) {
        throw new BadRequestException('Batsman 1 and Batsman 2 must be different players.');
    }
    assertPlayerInTeam(battingTeam, selection.strikerId, 'Batsman 1');
    assertPlayerInTeam(battingTeam, selection.nonStrikerId, 'Batsman 2');
    assertPlayerInTeam(bowlingTeam, selection.bowlerId, 'Bowler');
    if (innings.completedBatters.includes(selection.strikerId)) {
        throw new BadRequestException('Batsman 1 has already completed their batting allocation.');
    }
    if (innings.completedBatters.includes(selection.nonStrikerId)) {
        throw new BadRequestException('Batsman 2 has already completed their batting allocation.');
    }
    if (bowlerOversUsed(innings, next.rules, selection.bowlerId) >=
        next.oversPerPlayer) {
        throw new BadRequestException('This bowler has reached the configured overs-per-player limit.');
    }
    innings.strikerId = selection.strikerId;
    innings.nonStrikerId = selection.nonStrikerId;
    innings.bowlerId = selection.bowlerId;
    next.stage = 'live';
    next.timerRemaining = next.timerMinutes * 60;
    next.timerRunning = true;
    next.lastEvent = { label: 'Match Started', ts: Date.now() };
    return next;
}
export const THIRD_BALL_WARNING_LABEL = 'Next Ball is the Third Ball';
export const SECOND_BALL_WARNING_LABEL = 'Next Ball is the Second Ball';
/**
 * The audience warning rule of a match's tournament. Matches created before the Second Ball option only carry
 * the legacy thirdBallRule flag, which resolves exactly as it always did.
 */
export function ballWarningRuleOf(tournament) {
    const rule = tournament?.ballWarningRule;
    if (rule === 'second' || rule === 'third' || rule === 'none')
        return rule;
    return tournament?.thirdBallRule === true ? 'third' : 'none';
}
export function applyBall(match, input) {
    if (input.clientActionId && match.clientActionIds?.includes(input.clientActionId)) {
        return match;
    }
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (innings.closed || next.stage !== 'live') {
        throw new ConflictException('This match is not currently live.');
    }
    if (currentBallsLeft(innings, next.rules) === 0 && input.code !== 'REBALL') {
        throw new BadRequestException('Over complete - end the over before recording another delivery.');
    }
    const code = input.code;
    const extra = input.extraRuns ?? 0;
    let value = 0;
    let kind = 'run';
    let legal = true;
    let strikeChanges = false;
    if (RUN_CODES.includes(code)) {
        value = Number(code);
        kind = 'run';
        legal = true;
        strikeChanges = value >= 1;
    }
    else if (EXTRA_CODES.some((item) => item.code === code)) {
        value = next.rules.extraValue + extra;
        kind = 'extra';
        legal = true;
        strikeChanges = false;
    }
    else if (DISMISSAL_CODES.some((item) => item.code === code)) {
        value = next.rules.dismissalPenalty;
        kind = 'dismissal';
        legal = true;
        strikeChanges = false;
    }
    else if (code === 'REBALL') {
        value = 0;
        kind = 'reball';
        legal = false;
    }
    else {
        throw new BadRequestException('Unsupported ball code.');
    }
    if (input.changeStrike !== undefined)
        strikeChanges = input.changeStrike;
    // Audience announcements use a "next ball" warning when the tournament enables one. The
    // underlying ball/scoring data remains unchanged; only the displayed event label is replaced:
    //  - Third Ball:  on the second consecutive dot within the same skin (unchanged).
    //  - Second Ball: on every dot ball.
    const previousBall = innings.balls[innings.balls.length - 1];
    const warningRule = ballWarningRuleOf(next.tournament);
    const thirdBallWarning = warningRule === 'third' &&
        code === '0' &&
        previousBall?.code === '0' &&
        previousBall.skin === innings.skin;
    const secondBallWarning = warningRule === 'second' && code === '0';
    const label = thirdBallWarning
        ? THIRD_BALL_WARNING_LABEL
        : secondBallWarning
            ? SECOND_BALL_WARNING_LABEL
            : describe(code, extra);
    const scoreToId = scoringBatterId(next, innings, input);
    const ball = {
        id: input.clientActionId ?? uid(),
        code,
        label,
        value,
        extraRuns: extra,
        legal,
        kind,
        strikerId: scoreToId,
        nonStrikerId: innings.nonStrikerId,
        bowlerId: innings.bowlerId,
        skin: innings.skin,
        over: innings.over,
        ts: Date.now(),
    };
    innings.balls.push(ball);
    if (input.clientActionId) {
        next.clientActionIds = [...(next.clientActionIds ?? []), input.clientActionId].slice(-500);
    }
    if (legal)
        innings.legalBalls += 1;
    if (strikeChanges) {
        const striker = innings.strikerId;
        innings.strikerId = innings.nonStrikerId;
        innings.nonStrikerId = striker;
    }
    next.lastEvent = { label, ts: Date.now() };
    return next;
}
export function undoLastBall(match, clientActionId) {
    if (clientActionId && match.clientActionIds?.includes(clientActionId)) {
        return match;
    }
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (innings.balls.length === 0) {
        throw new BadRequestException('There is no ball to undo.');
    }
    const ball = innings.balls.pop();
    if (!ball)
        throw new NotFoundException('Last ball not found.');
    innings.skin = ball.skin;
    innings.over = ball.over;
    // A Mankad, or a run-out of the non-striker, stores the dismissed non-striker as BOTH
    // ball.strikerId (the batter the ball is charged to) and ball.nonStrikerId. Restoring the pair
    // from such a ball made both batters the same player. Those balls never rotate strike, so the
    // pair already in place is the correct pre-ball pair.
    if (ball.strikerId !== ball.nonStrikerId) {
        innings.strikerId = ball.strikerId;
        innings.nonStrikerId = ball.nonStrikerId;
    }
    innings.bowlerId = ball.bowlerId;
    innings.legalBalls = innings.balls.filter((item) => item.skin === ball.skin && item.over === ball.over && item.legal).length;
    innings.closed = false;
    next.stage = 'live';
    if (clientActionId) {
        next.clientActionIds = [...(next.clientActionIds ?? []), clientActionId].slice(-500);
    }
    next.lastEvent = { label: `Undo - ${ball.label}`, ts: Date.now() };
    return next;
}
export function swapStrike(match) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    const striker = innings.strikerId;
    innings.strikerId = innings.nonStrikerId;
    innings.nonStrikerId = striker;
    next.lastEvent = { label: 'Strike Changed', ts: Date.now() };
    return next;
}
export function cueOverBreak(match) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (next.stage !== 'live' || innings.closed) {
        throw new ConflictException('An over break can only be shown while the match is live.');
    }
    if (currentBallsLeft(innings, next.rules) !== 0) {
        throw new BadRequestException('The over must be complete before showing the over break.');
    }
    next.broadcastCue = { type: 'over-break', ts: Date.now() };
    return next;
}
export function correctCurrentSkinBatter(match, targetPlayerId, replacementPlayerId) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (next.stage !== 'live' || innings.closed) {
        throw new ConflictException('A batter can only be corrected while the match is live.');
    }
    if (targetPlayerId !== innings.strikerId && targetPlayerId !== innings.nonStrikerId) {
        throw new BadRequestException('Only a current batter can be corrected.');
    }
    if (targetPlayerId === replacementPlayerId) {
        throw new BadRequestException('Select a different replacement player.');
    }
    const battingTeam = next.teams[innings.battingTeam];
    assertPlayerInTeam(battingTeam, replacementPlayerId, 'Replacement batter');
    const otherActiveId = targetPlayerId === innings.strikerId ? innings.nonStrikerId : innings.strikerId;
    if (replacementPlayerId === otherActiveId) {
        throw new BadRequestException('The replacement is already the other active batter.');
    }
    if (innings.completedBatters.includes(replacementPlayerId)) {
        throw new BadRequestException('The replacement has already completed their batting allocation.');
    }
    rewriteCurrentSkinBatterReferences(next, targetPlayerId, replacementPlayerId);
    next.lastEvent = { label: 'Batsman Changed', ts: Date.now() };
    return next;
}
/** Rewrites identity references only; scoring values and match progression are untouched. */
export function rewriteCurrentSkinBatterReferences(match, targetPlayerId, replacementPlayerId) {
    const innings = currentInningsOrThrow(match);
    for (const ball of innings.balls) {
        if (ball.skin !== innings.skin)
            continue;
        if (ball.strikerId === targetPlayerId)
            ball.strikerId = replacementPlayerId;
        if (ball.nonStrikerId === targetPlayerId)
            ball.nonStrikerId = replacementPlayerId;
    }
    if (innings.strikerId === targetPlayerId)
        innings.strikerId = replacementPlayerId;
    if (innings.nonStrikerId === targetPlayerId)
        innings.nonStrikerId = replacementPlayerId;
    return match;
}
export function correctCurrentOverBowler(match, targetPlayerId, replacementPlayerId) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (next.stage !== 'live' || innings.closed) {
        throw new ConflictException('A bowler can only be corrected while the match is live.');
    }
    if (innings.bowlerId !== targetPlayerId) {
        throw new BadRequestException('Only the current bowler can be corrected.');
    }
    if (targetPlayerId === replacementPlayerId) {
        throw new BadRequestException('Select a different replacement player.');
    }
    const bowlingTeam = next.teams[innings.battingTeam === 0 ? 1 : 0];
    assertPlayerInTeam(bowlingTeam, replacementPlayerId, 'Replacement bowler');
    const currentOverLegalBalls = innings.balls.filter((ball) => ball.skin === innings.skin && ball.over === innings.over && ball.legal).length;
    const replacementLegalBallsOutsideCurrentOver = innings.balls.filter((ball) => ball.bowlerId === replacementPlayerId &&
        ball.legal &&
        (ball.skin !== innings.skin || ball.over !== innings.over)).length;
    const maximumLegalBalls = next.oversPerPlayer * next.rules.ballsPerOver;
    if (replacementLegalBallsOutsideCurrentOver >= maximumLegalBalls ||
        replacementLegalBallsOutsideCurrentOver + currentOverLegalBalls >
            maximumLegalBalls) {
        throw new BadRequestException('The replacement bowler would exceed the configured overs-per-player limit.');
    }
    rewriteCurrentOverBowlerReferences(next, targetPlayerId, replacementPlayerId);
    return next;
}
/** Rewrites only the current-over bowler identity; delivery values remain untouched. */
export function rewriteCurrentOverBowlerReferences(match, targetPlayerId, replacementPlayerId) {
    const innings = currentInningsOrThrow(match);
    for (const ball of innings.balls) {
        if (ball.skin !== innings.skin || ball.over !== innings.over)
            continue;
        if (ball.bowlerId === targetPlayerId)
            ball.bowlerId = replacementPlayerId;
    }
    if (innings.bowlerId === targetPlayerId)
        innings.bowlerId = replacementPlayerId;
    return match;
}
export function endOver(match, nextBowlerId, adjustment = 0) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    const bowlingTeam = next.teams[innings.battingTeam === 0 ? 1 : 0];
    if (!isOverComplete(innings, next.rules)) {
        throw new BadRequestException('End Over is only available after the over is complete.');
    }
    if (isLastOverOfSkin(next, innings)) {
        throw new BadRequestException('Use End Skin after the last over of a skin.');
    }
    assertPlayerInTeam(bowlingTeam, nextBowlerId, 'Next bowler');
    if (bowlerOversUsed(innings, next.rules, nextBowlerId) >= next.oversPerPlayer) {
        throw new BadRequestException('This bowler has reached the configured overs-per-player limit.');
    }
    if (adjustment !== 0) {
        innings.balls.push({
            id: uid(),
            code: 'ADJ',
            label: adjustment > 0 ? `Over Bonus +${adjustment}` : `Over Penalty ${adjustment}`,
            value: adjustment,
            extraRuns: 0,
            legal: false,
            kind: 'reball',
            strikerId: innings.strikerId,
            nonStrikerId: innings.nonStrikerId,
            bowlerId: innings.bowlerId,
            skin: innings.skin,
            over: innings.over,
            ts: Date.now(),
        });
    }
    innings.over += 1;
    innings.legalBalls = 0;
    innings.bowlerId = nextBowlerId;
    const striker = innings.strikerId;
    innings.strikerId = innings.nonStrikerId;
    innings.nonStrikerId = striker;
    next.lastEvent = {
        label: adjustment === 0
            ? 'Over Complete'
            : adjustment > 0
                ? `Over Complete - Bonus +${adjustment}`
                : `Over Complete - Penalty ${adjustment}`,
        ts: Date.now(),
    };
    return next;
}
export function endSkin(match, nextSelection) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (!isSkinComplete(next, innings)) {
        throw new BadRequestException('End Skin is only available after the final over of the skin is complete.');
    }
    const totals = statsFor(innings, next.rules).skinTotals;
    innings.skinTotals[innings.skin] = totals[innings.skin] ?? 0;
    innings.completedBatters.push(innings.strikerId, innings.nonStrikerId);
    if (innings.skin + 1 < next.skins) {
        if (!nextSelection) {
            throw new BadRequestException('Next batting pair and bowler are required.');
        }
        const battingTeam = next.teams[innings.battingTeam];
        const bowlingTeam = next.teams[innings.battingTeam === 0 ? 1 : 0];
        if (nextSelection.strikerId === nextSelection.nonStrikerId) {
            throw new BadRequestException('Next batters must be different players.');
        }
        assertPlayerInTeam(battingTeam, nextSelection.strikerId, 'Next batsman 1');
        assertPlayerInTeam(battingTeam, nextSelection.nonStrikerId, 'Next batsman 2');
        assertPlayerInTeam(bowlingTeam, nextSelection.bowlerId, 'Next bowler');
        if (innings.completedBatters.includes(nextSelection.strikerId) ||
            innings.completedBatters.includes(nextSelection.nonStrikerId)) {
            throw new BadRequestException('A completed batter cannot be selected again.');
        }
        if (bowlerOversUsed(innings, next.rules, nextSelection.bowlerId) >=
            next.oversPerPlayer) {
            throw new BadRequestException('This bowler has reached the configured overs-per-player limit.');
        }
        innings.skin += 1;
        innings.over = 0;
        innings.legalBalls = 0;
        innings.strikerId = nextSelection.strikerId;
        innings.nonStrikerId = nextSelection.nonStrikerId;
        innings.bowlerId = nextSelection.bowlerId;
        next.lastEvent = { label: `Batsman Changed · Skin ${innings.skin + 1} Started`, ts: Date.now() };
    }
    else {
        next.lastEvent = { label: 'Skin Complete', ts: Date.now() };
    }
    return next;
}
export function endInnings(match) {
    const next = clone(match);
    const innings = currentInningsOrThrow(next);
    if (!isInningsComplete(next, innings)) {
        throw new BadRequestException('End Innings is only available after all configured overs are complete.');
    }
    innings.closed = true;
    if (next.innings.length === 1) {
        const other = (innings.battingTeam === 0 ? 1 : 0);
        next.innings.push(newInnings(other));
        next.current = 1;
        next.stage = 'innings-break';
        next.timerRemaining = next.timerMinutes * 60;
        next.timerRunning = false;
        next.lastEvent = { label: 'Innings Break', ts: Date.now() };
    }
    else {
        next.stage = 'complete';
        next.timerRunning = false;
        next.lastEvent = { label: 'Match Complete', ts: Date.now() };
    }
    return next;
}
export function endMatch(match) {
    const next = clone(match);
    const innings = next.innings[next.current];
    if (!innings || !isMatchOversRequirementMet(next)) {
        throw new BadRequestException(`End Match is only available after ${matchOversRequired(next)} legal overs are complete.`);
    }
    if (innings)
        innings.closed = true;
    next.stage = 'complete';
    next.timerRunning = false;
    next.lastEvent = { label: 'Match Complete', ts: Date.now() };
    return next;
}
export function updateTimer(match, input) {
    // A bare clock tick (new remaining time, no run/pause flag) may only move a RUNNING clock forward.
    // A tick that was queued behind a Pause, sent by a second device just before it, or retried late
    // after a reconnect must not edit a paused clock or rewind it. Pause/Resume requests carry
    // timerRunning, so they are never treated as ticks.
    const isTick = input.timerRemaining !== undefined && input.timerRunning === undefined;
    if (isTick && (!match.timerRunning || Math.floor(input.timerRemaining) >= match.timerRemaining)) {
        return match;
    }
    const next = clone(match);
    if (input.timerRemaining !== undefined) {
        next.timerRemaining = Math.max(0, Math.floor(input.timerRemaining));
    }
    if (input.timerRunning !== undefined) {
        next.timerRunning = input.timerRunning;
    }
    return next;
}
export function buildScorecard(match) {
    return {
        match,
        innings: match.innings.map((innings) => {
            const battingTeam = match.teams[innings.battingTeam];
            const bowlingTeam = match.teams[innings.battingTeam === 0 ? 1 : 0];
            const stats = statsFor(innings, match.rules);
            return {
                battingTeam,
                bowlingTeam,
                total: stats.total,
                skinTotals: stats.skinTotals,
                overTotals: stats.overTotals,
                batting: stats.bat,
                bowling: stats.bowl,
            };
        }),
        skinsWon: skinsWon(match),
        result: resultText(match),
    };
}
function currentInningsOrThrow(match) {
    const innings = match.innings[match.current];
    if (!innings)
        throw new NotFoundException('Current innings was not found.');
    return innings;
}
function assertPlayerInTeam(team, playerId, label) {
    if (!team.players.some((player) => player.id === playerId)) {
        throw new BadRequestException(`${label} must belong to ${team.name}.`);
    }
}
function scoringBatterId(match, innings, input) {
    if (input.code === 'M')
        return innings.nonStrikerId;
    if (input.code !== 'R')
        return innings.strikerId;
    const outId = input.dismissalBatterId;
    if (!outId) {
        throw new BadRequestException('Run Out requires selecting which batter is out.');
    }
    if (outId !== innings.strikerId && outId !== innings.nonStrikerId) {
        const battingTeam = match.teams[innings.battingTeam];
        assertPlayerInTeam(battingTeam, outId, 'Run out batter');
        throw new BadRequestException('Run Out batter must be one of the current batters.');
    }
    return outId;
}
function matchOversRequired(match) {
    return match.rules.matchOversRequired ?? DEFAULT_RULES.matchOversRequired;
}
function clone(value) {
    return JSON.parse(JSON.stringify(value));
}
