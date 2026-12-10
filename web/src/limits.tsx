import { shortAge, shortCount, windowName } from '../../src/format.ts';
import type { BurnRate, LimitStatus } from '../../src/model.ts';

/** From this much of a window on, its gauge calls for attention. */
const highPercent = 80;

function Gauge({ window, now }: { window: LimitStatus['windows'][number]; now: number }) {
  const used = Math.round(window.used);
  const name = windowName(window.name);
  // How far into the window the time is: use ahead of it will not last.
  const elapsed =
    window.from !== null && window.resetsAt !== null
      ? Math.min(100, Math.max(0, ((now - window.from) / (window.resetsAt - window.from)) * 100))
      : null;
  return (
    <div className={`gauge${window.used >= highPercent ? ' high' : ''}`}>
      <div className="gauge-head">
        <span>{name}</span>
        <strong>{used} %</strong>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: <meter> cannot show how much of the time has passed */}
      <div
        className="track"
        role="meter"
        aria-label={`${name} window used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, used)}
      >
        <svg viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
          <rect className="fill" width={Math.min(100, window.used)} height="4" />
          {elapsed !== null && (
            <rect className="elapsed" x={Math.min(99.4, elapsed)} width="0.6" height="4" />
          )}
        </svg>
      </div>
      <p>
        {window.projectedAt !== null && (
          <span className="warn">
            {window.projectedAt <= now
              ? 'Used up. '
              : `At this pace, used up in ${shortAge(window.projectedAt - now)}. `}
          </span>
        )}
        {window.resetsAt !== null && `Resets in ${shortAge(window.resetsAt - now)}.`}
      </p>
    </div>
  );
}

/** One gauge per account and window, and how fast tokens go. */
export function Limits({
  limits,
  burn,
  now,
}: {
  limits: LimitStatus[] | undefined;
  burn: BurnRate | undefined;
  now: number;
}) {
  if (!limits) return null;
  return (
    <section className="limits" aria-label="Plan limits">
      {limits.map((limit) => (
        <div className="account" key={limit.account.id}>
          <h2>{limit.account.name}</h2>
          {limit.windows.length === 0 ? (
            <p className="unknown">
              Limits unknown.
              {limit.provider === 'claude' && (
                <>
                  {' '}
                  They come from Claude Code’s status line: see <code>fleet statusline --help</code>.
                </>
              )}
            </p>
          ) : (
            <>
              {limit.windows.map((window) => (
                <Gauge key={window.name} window={window} now={now} />
              ))}
              {limit.readAt !== null && now - limit.readAt > 10 * 60 * 1000 && (
                <p className="faint">As of {shortAge(now - limit.readAt)} ago.</p>
              )}
            </>
          )}
        </div>
      ))}
      {burn && (
        <div className="burn">
          <strong>{shortCount(Math.round(burn.output))}</strong> tokens out a minute, over the last{' '}
          {burn.minutes} min
        </div>
      )}
    </section>
  );
}
