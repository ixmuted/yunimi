import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import { buildConversationKey } from '../../../../core/pipeline/message-orchestrator.js';
import { formatUtcResetCountdown } from '../../../../shared/date.helpers.js';
import { truncateText } from '../../../../shared/text.helpers.js';
import type { MemoryContext } from '../../../../core/ports/memory.port.js';
import { assertManageGuild } from '../../../../shared/discord.helpers.js';
import { YUNIMI_ACCENT_COLOR, v2EphemeralFlags } from '../../../../shared/ui.helpers.js';
import {
  SETTINGS_CUSTOM_IDS,
  buildNavRow,
  divider,
  panelAutoDeleter,
  toggleBtn,
  type SettingsUiDeps,
} from './settings.helpers.js';

function formatCustomKeyStatus(
  groqKey?: string | null,
  geminiKey?: string | null,
): string {
  const mask = (k: string): string => (k.length > 4 ? `...${k.slice(-4)}` : 'set');
  const hasGroq = Boolean(groqKey?.trim());
  const hasGemini = Boolean(geminiKey?.trim());
  if (hasGroq && hasGemini) {
    return `Groq (${mask(groqKey!.trim())}) + Gemini (${mask(geminiKey!.trim())})`;
  }
  if (hasGroq) return `Groq (${mask(groqKey!.trim())})`;
  if (hasGemini) return `Gemini (${mask(geminiKey!.trim())})`;
  return 'Global';
}

export function renderMainSettingsHub(
  canManageGuild: boolean,
  isOwnerServer = false,
  isOwnerUser = false,
): ContainerBuilder {
  const userDesc =
    isOwnerServer || isOwnerUser
      ? '**User Settings**\nReply style, continuous reply, persona, and unified memory.'
      : '**User Settings**\nReply style, continuous reply, and persona.';
  const serverDesc = isOwnerServer
    ? '**Server Settings**\nServer style, override, channels, and unified server memory.'
    : '**Server Settings**\nServer style, override, and channels.';

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### Yunimi Settings\nPick a panel below. All changes save automatically.',
      ),
    )
    .addSeparatorComponents(divider())
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(userDesc))
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.NAV_USER_P1)
            .setLabel('Open ›')
            .setStyle(ButtonStyle.Primary),
        ),
    );

  if (canManageGuild) {
    container
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(serverDesc))
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.NAV_SERVER_P1)
              .setLabel('Open ›')
              .setStyle(ButtonStyle.Secondary),
          ),
      );
  }

  container
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('-# Auto-closes after 5 min of inactivity.'),
    );

  return container;
}

export async function renderUserSettingsPage(
  page: 1 | 2,
  userId: string,
  guildId: string | null,
  deps: SettingsUiDeps,
  opts: { confirmClear?: boolean; statusNote?: string } = {},
): Promise<ContainerBuilder> {
  const [user, guild, quota] = await Promise.all([
    deps.settingsService.getUserSettings(userId),
    guildId ? deps.settingsService.getGuildSettings(guildId) : Promise.resolve(null),
    deps.quotaService.getStatus(userId, null),
  ]);

  const isOwnerServer = Boolean(guildId && deps.ownerGuildIds?.has(guildId));
  const isOwnerUser = Boolean(deps.ownerUserIds?.has(userId));
  const hasUserFeatureAccess = isOwnerServer || isOwnerUser;
  const crossOn = Boolean(user.crossContextEnabled);
  const lockedByServer = Boolean(guild?.serverOverride && !(hasUserFeatureAccess && crossOn));
  const fastModeLockedByServer = Boolean(guild?.serverOverride);
  const page2Title = hasUserFeatureAccess ? 'Memory & Data' : 'Data & Quota';

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### User Settings  •  ${page === 1 ? 'Style & Behavior' : page2Title}`,
      ),
    )
    .addSeparatorComponents(divider());

  if (page === 1) {
    const persLabel = user.customPersonality
      ? truncateText(user.customPersonality, 60)
      : 'Default';
    const keyLabel = formatCustomKeyStatus(
      user.customGroqApiKey,
      hasUserFeatureAccess ? user.customGeminiApiKey : null,
    );

    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Reply Style**${lockedByServer ? ' *(server override active)*' : ''}\nStandard sends clean chat text; Card wraps replies in a green box.`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_FMT_TEXT)
            .setLabel('Standard')
            .setStyle(user.responseFormat === 'text' ? ButtonStyle.Primary : ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_FMT_V2)
            .setLabel('Card')
            .setStyle(
              user.responseFormat === 'v2_card' ? ButtonStyle.Primary : ButtonStyle.Secondary,
            ),
        ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Continuous Reply**\nChat without pinging `@Yunimi` in allowed channels.',
            ),
          )
          .setButtonAccessory(toggleBtn(SETTINGS_CUSTOM_IDS.USER_CONT_TOGGLE, user.continuousReply)),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              hasUserFeatureAccess
                ? `**Fast Mode**${fastModeLockedByServer ? ' *(server override active)*' : ''}\nQuick text-only replies (personality + last 5 msgs, no memory or tools).`
                : '**Fast Mode**\nAlways enabled (fast mode only).',
            ),
          )
          .setButtonAccessory(
            hasUserFeatureAccess
              ? toggleBtn(SETTINGS_CUSTOM_IDS.USER_FAST_TOGGLE, user.fastMode ?? true)
              : new ButtonBuilder()
                  .setCustomId(SETTINGS_CUSTOM_IDS.USER_FAST_TOGGLE)
                  .setLabel('On')
                  .setStyle(ButtonStyle.Success)
                  .setDisabled(true),
          ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Timezone, Persona & Custom Key**\nTZ: \`${user.timezone}\`  •  Persona: \`${persLabel}\`  •  Key: \`${keyLabel}\``,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_OPEN)
            .setLabel('Timezone')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_OPEN)
            .setLabel('Persona')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_KEY_OPEN)
            .setLabel('Custom Key')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_CLEAR)
            .setLabel('Reset Persona')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!user.customPersonality),
        ),
      );
  } else {
    const resetText = formatUtcResetCountdown();
    const unifiedMemOn = hasUserFeatureAccess && Boolean(user.memoryEnabled);
    const memCtx: MemoryContext = guildId
      ? { kind: 'guild', userId, guildId }
      : { kind: 'dm', userId };
    const histKey = unifiedMemOn ? `user:${userId}` : `dm:${userId}`;

    const [hasHistory, profile, facts] = await Promise.all([
      deps.conversationRepo.hasHistory
        ? deps.conversationRepo.hasHistory({ scopeType: 'user', scopeId: userId }).catch(() => false)
        : deps.conversationRepo.getRecent(histKey, 1).then((r) => r.length > 0).catch(() => false),
      hasUserFeatureAccess && deps.memoryService
        ? deps.memoryService.getOrLoadProfile(userId).catch(() => null)
        : Promise.resolve(null),
      hasUserFeatureAccess && deps.memoryService
        ? deps.memoryService.listVisibleFacts(memCtx).catch(() => [])
        : Promise.resolve([]),
    ]);
    const hasMemory = hasUserFeatureAccess && Boolean(profile?.card || facts.length > 0);
    const hasAnyData = hasHistory || hasMemory;

    if (hasUserFeatureAccess) {
      container
        .addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(
              new TextDisplayBuilder().setContent(
                '**Memory**\nRemember your profile, facts & chat history across servers and DMs (keeps your personal style).',
              ),
            )
            .setButtonAccessory(toggleBtn(SETTINGS_CUSTOM_IDS.USER_MEM_TOGGLE, unifiedMemOn)),
        )
        .addSeparatorComponents(divider());
    }

    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Daily Quota**\nToday: **${quota.userUsed.toLocaleString('en-US')} / ${quota.userLimit.toLocaleString('en-US')}** msgs • Resets in ${resetText}`,
        ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          hasUserFeatureAccess
            ? `**Your Data**\nSaved facts: **${facts.length}**  •  History: **${hasHistory ? 'Available' : 'Empty'}**`
            : `**Your Data**\nHistory: **${hasHistory ? 'Available' : 'Empty'}**`,
        ),
      );

    const actionButtons: ButtonBuilder[] = [];
    if (hasUserFeatureAccess) {
      actionButtons.push(
        new ButtonBuilder()
          .setCustomId(SETTINGS_CUSTOM_IDS.USER_MEM_VIEW)
          .setLabel('View Memory')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(!hasMemory),
      );
    }
    actionButtons.push(
      new ButtonBuilder()
        .setCustomId(SETTINGS_CUSTOM_IDS.USER_DOWNLOAD_HIST)
        .setLabel('Download')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!hasHistory),
      new ButtonBuilder()
        .setCustomId(
          opts.confirmClear
            ? SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM
            : SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK,
        )
        .setLabel(opts.confirmClear ? 'Confirm Clear All' : 'Clear Data')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!hasAnyData),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...actionButtons),
    );
  }

  if (opts.statusNote) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${opts.statusNote}`));
  }

  container.addSeparatorComponents(divider()).addActionRowComponents(buildNavRow('user', page));
  return container;
}

export async function renderServerSettingsPage(
  page: 1 | 2,
  guildId: string,
  channelId: string,
  userId: string,
  deps: SettingsUiDeps,
  opts: { confirmClear?: boolean; statusNote?: string } = {},
): Promise<ContainerBuilder> {
  const [guild, quota] = await Promise.all([
    deps.settingsService.getGuildSettings(guildId),
    deps.quotaService.getStatus(userId, guildId),
  ]);
  const isOwnerServer = Boolean(deps.ownerGuildIds?.has(guildId));

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### Server Settings  •  ${page === 1 ? 'Style & Persona' : isOwnerServer ? 'Channels & Memory' : 'Channels & Data'}`,
      ),
    )
    .addSeparatorComponents(divider());

  if (page === 1) {
    const persLabel = guild.customPersonality
      ? truncateText(guild.customPersonality, 60)
      : 'Default';

    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          '**Reply Style**\nDefault format for this server (Standard chat text or Card box).',
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FMT_TEXT)
            .setLabel('Standard')
            .setStyle(guild.responseFormat === 'text' ? ButtonStyle.Primary : ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FMT_V2)
            .setLabel('Card')
            .setStyle(
              guild.responseFormat === 'v2_card' ? ButtonStyle.Primary : ButtonStyle.Secondary,
            ),
        ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              isOwnerServer
                ? '**Server Override**\nApply this server’s style, persona & fast mode to members (style/persona respect Cross-Context; fast mode always follows server).'
                : '**Server Override**\nApply this server’s style & persona to members.',
            ),
          )
          .setButtonAccessory(
            toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_OVERRIDE_TOGGLE, guild.serverOverride),
          ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              isOwnerServer
                ? '**Fast Mode**\nQuick text-only replies (personality + last 5 msgs, no memory or tools). Enforced for all members when Server Override is On.'
                : '**Fast Mode**\nAlways enabled (fast mode only).',
            ),
          )
          .setButtonAccessory(
            isOwnerServer
              ? toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_FAST_TOGGLE, guild.fastMode ?? true)
              : new ButtonBuilder()
                  .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FAST_TOGGLE)
                  .setLabel('On')
                  .setStyle(ButtonStyle.Success)
                  .setDisabled(true),
          ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`**Server Persona**\nCurrent: \`${persLabel}\``),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_OPEN)
            .setLabel(guild.customPersonality ? 'Edit Persona' : 'Set Persona')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_CLEAR)
            .setLabel('Reset Persona')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!guild.customPersonality),
        ),
      );
  } else {
    const resetText = formatUtcResetCountdown();
    const thisChannelAuto = guild.continuousChannels.includes(channelId);
    const serverMemOn = Boolean(guild.serverMemoryEnabled);
    const allowedText =
      guild.allowedChannels.length > 0
        ? guild.allowedChannels.map((id) => `<#${id}>`).join(', ')
        : 'All channels';
    const convKey = buildConversationKey(guildId, channelId, userId, Boolean(guild.serverChatHistory));
    const [hasHistory, guildDoc, mediaQuota] = await Promise.all([
      deps.conversationRepo.hasHistory
        ? deps.conversationRepo.hasHistory({ scopeType: 'guild', scopeId: guildId }).catch(() => false)
        : deps.conversationRepo.getRecent(convKey, 1).then((r) => r.length > 0).catch(() => false),
      isOwnerServer && deps.guildMemoryService
        ? deps.guildMemoryService.getGuildDoc(guildId).catch(() => null)
        : Promise.resolve(null),
      isOwnerServer ? deps.quotaService.getMediaStatus(guildId).catch(() => null) : Promise.resolve(null),
    ]);
    const hasServerMem = isOwnerServer && Boolean(guildDoc?.card || (guildDoc?.facts?.length ?? 0) > 0);
    const hasAnyData = hasHistory || hasServerMem;

    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `**This Channel Auto-Reply** (<#${channelId}>)\nReply to everyone here without pings • Allowed: ${allowedText}`,
            ),
          )
          .setButtonAccessory(
            toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_TOGGLE_THIS_CONT_CH, thisChannelAuto),
          ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH)
            .setPlaceholder('Allowed channels')
            .setMinValues(0)
            .setMaxValues(10)
            .addChannelTypes(ChannelType.GuildText, ChannelType.PublicThread),
        ),
      )
      .addSeparatorComponents(divider());

    if (isOwnerServer) {
      container
        .addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(
              new TextDisplayBuilder().setContent(
                '**Server Memory**\nUnified server-wide shared history, server facts, roles & social context (DMs stay private).',
              ),
            )
            .setButtonAccessory(toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_MEM_TOGGLE, serverMemOn)),
        )
        .addSeparatorComponents(divider());
    }

    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        mediaQuota
          ? `**Data & Quota**\n500 msgs/day per user • GIFs & Memes: **${mediaQuota.used.toLocaleString('en-US')} / ${mediaQuota.limit.toLocaleString('en-US')}** • Resets in ${resetText}`
          : `**Data & Quota**\n500 msgs/day per user • Resets in ${resetText}`,
      ),
    );

    const serverButtons: ButtonBuilder[] = [];
    if (isOwnerServer) {
      serverButtons.push(
        new ButtonBuilder()
          .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_MEM_VIEW)
          .setLabel('View Memory')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(!hasServerMem),
      );
    }
    serverButtons.push(
      new ButtonBuilder()
        .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_DOWNLOAD_HIST)
        .setLabel('Download')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!hasHistory),
      new ButtonBuilder()
        .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALL_CH)
        .setLabel('Allow All')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(guild.allowedChannels.length === 0),
      new ButtonBuilder()
        .setCustomId(
          opts.confirmClear
            ? SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM
            : SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK,
        )
        .setLabel(opts.confirmClear ? 'Confirm Clear' : 'Clear Data')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!hasAnyData),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...serverButtons),
    );
  }

  if (opts.statusNote) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${opts.statusNote}`));
  }

  container.addSeparatorComponents(divider()).addActionRowComponents(buildNavRow('server', page));
  return container;
}

export async function replyWithMainSettingsHub(
  interaction: ChatInputCommandInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  const canManage = Boolean(interaction.guildId && assertManageGuild(interaction));
  const isOwnerServer = Boolean(interaction.guildId && deps.ownerGuildIds?.has(interaction.guildId));
  const isOwnerUser = Boolean(deps.ownerUserIds?.has(interaction.user.id));
  await interaction.reply({
    flags: v2EphemeralFlags(),
    components: [renderMainSettingsHub(canManage, isOwnerServer, isOwnerUser)],
  });
  panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
    interaction.deleteReply(),
  );
}
