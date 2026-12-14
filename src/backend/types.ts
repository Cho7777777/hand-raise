import type { GameState, OpenRoundOptions, RaiseResult } from '../core/game'

export type JoinFailure = 'empty-name' | 'too-many-teams' | 'error'
export type JoinResult = { ok: true; teamId: string } | { ok: false; reason: JoinFailure }

export type AdminFailure = 'bad-pin' | 'locked' | 'error'
export type AdminResult = { ok: true } | { ok: false; reason: AdminFailure }

/**
 * 서버와의 모든 통신. 라운드 열기 등 진행 권한이 필요한 동작은 `admin` 아래에만 있고
 * 서버가 PIN 을 직접 검증합니다. (화면에서 버튼을 숨기는 것만으로 막지 않습니다)
 */
export interface Backend {
  readonly kind: 'supabase' | 'local'
  /** 게임 상태 구독. 아직 게임이 없으면 null. 해제 함수를 반환합니다. */
  subscribe(onState: (state: GameState | null) => void): () => void
  onConnection(onChange: (connected: boolean) => void): () => void

  join(name: string): Promise<JoinResult>
  /** 서버 기준 현재 시각(ms). 카운트다운·터치 시간 표시에 씁니다. */
  now(): number

  /** 네트워크 오류는 예외로 던집니다. */
  raise(teamId: string, roundId: number): Promise<RaiseResult>
  /**
   * 터치 대결: 이 기기의 누적 터치 수를 보냅니다. 예외를 던지지 않습니다.
   * 서버가 받았거나 확정적으로 거절했으면 true, 네트워크 오류라 다시 보내 볼 만하면 false.
   */
  submitTaps(teamId: string, roundId: number, count: number): Promise<boolean>
  /** 터치 대결 집계 요청. 종료 + 여유 시간이 지난 뒤 처음 한 번만 효과가 있습니다. */
  finalizeTaps(roundId: number): Promise<void>

  readonly admin: {
    verify(pin: string): Promise<AdminResult>
    openRound(pin: string, options: OpenRoundOptions): Promise<AdminResult>
    closeRound(pin: string): Promise<AdminResult>
    /** 이번 문제 다시 시작: 차감된 횟수를 되돌리고 줄을 지운 뒤 다시 엽니다. */
    restartRound(pin: string): Promise<AdminResult>
    /** 오답: 답변 중인 팀을 오답 처리하고 다음 순서 팀을 올립니다. */
    markWrong(pin: string): Promise<AdminResult>
    /** 정답: 답변 중인 팀을 정답 처리하고 라운드를 마칩니다. */
    markCorrect(pin: string): Promise<AdminResult>
    setMaxRaises(pin: string, value: number): Promise<AdminResult>
    refundTeam(pin: string, teamId: string): Promise<AdminResult>
    /** 한 팀의 남은 횟수를 delta 만큼 조정합니다. (0 ~ 팀당 총 횟수) */
    adjustTeam(pin: string, teamId: string, delta: number): Promise<AdminResult>
    removeTeam(pin: string, teamId: string): Promise<AdminResult>
    resetUsage(pin: string): Promise<AdminResult>
    resetAll(pin: string): Promise<AdminResult>
  }
}
