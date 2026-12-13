import * as p from "@clack/prompts";
import { resolveLocale } from "../../i18n/locales.js";
import { isRecord } from "../../is-record.js";
import { loadConfig, saveConfig } from "./shared.js";

/** Enabling the cross-provider handoff is an explicit local choice; cancelling any prompt writes nothing. */
export async function configSubscriptionRouting(): Promise<void> {
  const cfg = loadConfig();
  const zh = resolveLocale(process.env.TOMO_LOCALE, typeof cfg.locale === "string" ? cfg.locale : undefined) === "zh-Hans";
  const current = isRecord(cfg.subscriptionRouting) ? cfg.subscriptionRouting : {};
  const preferred = current.preferred === "codex" ? "codex" : "claude";
  const choice = await p.select({
    message: zh ? "私聊优先用哪个订阅？" : "Which subscription should your private chat use first?",
    initialValue: current.enabled === true ? preferred : "off",
    options: [
      { value: "off", label: zh ? "关闭自动切换" : "Automatic switching off" },
      { value: "claude", label: zh ? "优先 Claude Code" : "Claude Code first" },
      { value: "codex", label: zh ? "优先 Codex CLI" : "Codex CLI first" },
    ],
  });
  if (p.isCancel(choice)) return;
  if (choice !== "off") {
    p.log.info(zh
      ? "启用后，私聊文字和本条消息附带的图片可发给 Anthropic 和 OpenAI。切换时，接手方会收到最近你在私聊里看到的对话文字。被调用的 Tomo 工具结果也会发给处理这条消息的服务商。两个 CLI 各自使用已有登录，Tomo 不复制登录凭据。"
      : "Your private chat can send text and attached images to both Anthropic and OpenAI. On a handoff, the other provider receives recent visible text from that conversation. Results from Tomo tools used in a turn go to the provider handling that turn. Each CLI uses its own login.");
    const consent = await p.confirm({ message: zh ? "允许这样的对话交接并启用自动切换？" : "Allow this handoff and enable automatic switching?", initialValue: false });
    if (p.isCancel(consent) || !consent) return;
  }
  cfg.subscriptionRouting = { enabled: choice !== "off", preferred: choice === "off" ? preferred : choice };
  saveConfig(cfg);
  p.log.success(zh ? "设置已保存。重启 Tomo 后生效。" : "Saved. Restart Tomo for this setting to take effect.");
}
