import { CliEventParser } from './cli-events.js';
import { runManagedProcess } from './managed-process.js';
import { QuotaResultSchema, quotaFailure, type QuotaResult } from './task-result.js';
import { ensureAgyVersion, AgyVersionError } from './agy-version.js';

export function quotaSnapshot(data: Record<string, unknown>): QuotaResult {
  const groups = QuotaResultSchema.shape.groups.parse(data.groups);
  const warnings: string[] = [];
  for (const group of groups) for (const bucket of group.buckets) {
    const fraction = bucket.remaining_fraction;
    let left: string;
    if (bucket.remaining_amount === 0) left = '0 次';
    else if (fraction !== null && fraction <= 0.1) left = Math.round(fraction * 1000) / 10 + '%';
    else continue;
    warnings.push(`${group.name} / ${bucket.name} 基础配额剩余 ${left}，重置 ${bucket.reset_time ?? '未知'}。原生 credits 设置不变，快照不能保证整个任务有足够额度。`);
  }
  return { status: 'SUCCESS', checkedAt: new Date().toISOString(), groups, warnings, errorCode: null, errorMessage: null };
}

// 只检查执行器的明确错误，不能从模型正文或单独的 HTTP 429 推断额度耗尽。
export function isQuotaExhaustion(...messages: (string | null | undefined)[]): boolean {
  // 按来源优先级查找，同一来源从末行回溯。明确的限流结论不能被早期重试日志覆盖。
  for (const message of messages) for (const line of message?.split(/[\r\n]+/).reverse() ?? []) {
    if (/\b(?:NON_RETRYABLE_QUOTA_EXCEEDED|5-hour usage limit reached)\b/i.test(line)) return true;
    if (/\b(?:RETRYABLE_QUOTA_EXCEEDED|per minute|per second|capacity)\b/i.test(line)) return false;
    if (/\b(?:quota|credits?)\s+(?:(?:is|are|has been|have been)\s+)?(?:exhausted|depleted|insufficient|used up|exceeded)\b/i.test(line)
      || /\b(?:insufficient|not enough|out of)\s+(?:AI\s+)?(?:quota|credits?)\b/i.test(line)
      || /\b(?:exhausted|depleted|used up)\s+(?:(?:your|the|available|AI)\s+)?(?:quota|credits?)\b/i.test(line)
      || /\b(?:billing|daily|weekly)\s+(?:cap|limit)\s+(?:exceeded|exhausted|reached)\b/i.test(line)
      || /(?:额度|配额)(?:已|已经|现已|目前)?(?:不足|耗尽|用完)|余额不足/.test(line)) return true;
    if (/\b(?:too many requests|(?:HTTP\s+)?429|rate limit(?:ed)?)\b/i.test(line)) return false;
  }
  return false;
}

function quotaInterruption(signal?: AbortSignal, error?: string): QuotaResult | undefined {
  if (error === 'TIMEOUT' || signal?.reason === 'TIMEOUT' || signal?.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    return quotaFailure('TIMEOUT', 'TIMEOUT');
  }
  if (signal?.aborted || error === 'CANCELLED') return quotaFailure('CANCELLED', 'CANCELLED');
}

export async function queryNativeQuota(executable: string, prefix: string[], options: {
  cwd: string; signal?: AbortSignal; onSpawn?: (pid: number) => void; onExit?: (pid: number) => void
}): Promise<QuotaResult> {
  const parser = new CliEventParser(undefined, 5 * 1024 * 1024, 'usage');
  let code = 'QUOTA_QUERY_FAILED';
  try {
    await ensureAgyVersion(executable, prefix, options);
    // 固定原生命令：没有任务提示、会话 ID 或 --disable-slash-commands。
    const output = await runManagedProcess(executable, [...prefix, '-p', '/usage', '--output-format', 'stream-json', '--print-timeout', '10s'], {
      ...options, timeoutMs: 15000, streamingOutput: true, onStdoutChunk: chunk => parser.push(chunk)
    });
    if (!output.stopped) {
      const diagnostic = output.stderr.includes('AGY_MCP_STOP_DIAGNOSTIC:') ? '\n' + output.stderr.trim() : '';
      return quotaFailure('PROCESS_TERMINATION_UNCONFIRMED', 'PROCESS_TERMINATION_UNCONFIRMED' + diagnostic);
    }
    const interrupted = quotaInterruption(options.signal, output.error);
    if (interrupted) return interrupted;
    const envelope = parser.finish();
    if (output.error || output.exitCode !== 0 || envelope?.status !== 'SUCCESS' || envelope.error?.trim() || !envelope.command || envelope.conversation_id) {
      const failure = parser.protocolError ? 'CLI_OUTPUT_INVALID' : 'QUOTA_QUERY_FAILED';
      const message = envelope?.error || parser.protocolError || output.error || output.stderr.trim() || 'Native /usage query failed';
      return quotaFailure(failure, message);
    }
    code = 'CLI_OUTPUT_INVALID';
    return quotaSnapshot(envelope.command.data);
  } catch (error) {
    if (error instanceof AgyVersionError) code = error.code;
    return quotaInterruption(options.signal) ?? quotaFailure(code, error instanceof Error ? error.message : String(error));
  }
}
