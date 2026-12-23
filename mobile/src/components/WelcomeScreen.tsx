import {
  ArrowRight,
  GitPullRequest,
  MessageSquare,
  Monitor,
  Moon,
  SquareKanban,
  Sun,
} from "./icons/phiIconSet";
import type { ThemeMode } from "../App";
import phiLogoLight from "../assets/phi/phi-logo-light.png";
import phiLogoDark from "../assets/phi/phi-logo-dark.png";

const HIGHLIGHTS = [
  { icon: MessageSquare, label: "多角色协作对话" },
  { icon: SquareKanban, label: "推进工作区任务" },
  { icon: GitPullRequest, label: "审阅代码变更差异" },
] as const;

export function WelcomeScreen({
  theme,
  onCycleTheme,
  onStart,
}: {
  theme: ThemeMode;
  onCycleTheme: () => void;
  onStart: () => void;
}) {
  return (
    <div className="pm-welcome" role="region" aria-label="欢迎使用 PHI">
      <div className="pm-welcome-ambient" aria-hidden />

      <header className="pm-welcome-top">
        <button
          type="button"
          className="pm-float-btn"
          aria-label={
            theme === "light"
              ? "当前浅色，点击切换深色"
              : theme === "dark"
                ? "当前深色，点击跟随系统"
                : "当前跟随系统，点击切换浅色"
          }
          onClick={onCycleTheme}
        >
          {theme === "light" ? (
            <Sun size={21} strokeWidth={1.9} />
          ) : theme === "dark" ? (
            <Moon size={21} strokeWidth={1.9} />
          ) : (
            <Monitor size={21} strokeWidth={1.9} />
          )}
        </button>
      </header>

      <main className="pm-welcome-center">
        <div className="pm-welcome-emblem" aria-hidden>
          <span className="pm-welcome-ring pm-welcome-ring-outer" />
          <span className="pm-welcome-ring pm-welcome-ring-mid" />
          <span className="pm-welcome-ring pm-welcome-ring-inner" />
          <div className="pm-welcome-logo-wrap">
            <img
              src={phiLogoLight}
              alt=""
              className="pm-welcome-logo pm-brand-logo-light"
            />
            <img
              src={phiLogoDark}
              alt=""
              className="pm-welcome-logo pm-brand-logo-dark"
            />
            <span className="pm-welcome-signal" />
          </div>
        </div>

        <h1 className="pm-welcome-title">PHI</h1>
        <p className="pm-welcome-tagline">一人成军，各司其职</p>
        <p className="pm-welcome-sub">端到端加密直连电脑，随时指挥 AI 团队</p>

        <ul className="pm-welcome-list">
          {HIGHLIGHTS.map(({ icon: Icon, label }, idx) => (
            <li
              key={label}
              className="pm-welcome-item"
              style={{ animationDelay: `${260 + idx * 75}ms` }}
            >
              <span className="pm-welcome-item-icon" aria-hidden>
                <Icon size={20} strokeWidth={1.9} />
              </span>
              <span>{label}</span>
            </li>
          ))}
        </ul>
      </main>

      <footer className="pm-welcome-footer">
        <button type="button" className="pm-welcome-cta" onClick={onStart}>
          <span>开始连接电脑</span>
          <ArrowRight size={20} strokeWidth={2.2} />
        </button>
        <p className="pm-welcome-note">本地优先 · 无需注册云端账号</p>
      </footer>
    </div>
  );
}
