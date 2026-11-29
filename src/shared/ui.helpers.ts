import {
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} from 'discord.js';
import { truncateText } from './text.helpers.js';

export const YUNIMI_ACCENT_COLOR = 0x5865f2;
export const YUNIMI_ERROR_COLOR = 0xed4245;
export const YUNIMI_WARN_COLOR = 0xfee75c;

export function buildInfoCard(title: string, body: string, footer?: string): ContainerBuilder {
  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${title}`))
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(truncateText(body, 3800)));

  if (footer) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(false),
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footer}`));
  }

  return container;
}

export function buildErrorCard(message: string): ContainerBuilder {
  return new ContainerBuilder()
    .setAccentColor(YUNIMI_ERROR_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**Notice**\n${truncateText(message, 3800)}`),
    );
}

export function buildQuotaCard(
  scope: 'user' | 'guild',
  used: number,
  limit: number,
  resetInText: string,
): ContainerBuilder {
  const label = scope === 'user' ? 'Daily User Quota Reached' : 'Daily Server Quota Reached';
  return new ContainerBuilder()
    .setAccentColor(YUNIMI_WARN_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${label}`))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `Usage: **${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}** messages today.\nResets automatically at **00:00 UTC** (in ${resetInText}).`,
      ),
    );
}

export function buildV2ResponseCard(body: string, footer?: string): ContainerBuilder {
  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(truncateText(body, 3900)));

  if (footer) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footer}`));
  }

  return container;
}

export function v2EphemeralFlags(): number {
  return MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral;
}
