import { Command } from '@sapphire/framework';
import {
	ChannelType,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	type ChatInputCommandInteraction,
	type Guild,
	type GuildTextBasedChannel
} from 'discord.js';
import { buildHoneypotWarning, honeypotStore, randomHoneypotChannelName, type HoneypotEntry } from '../lib/honeypot';

const REQUIRED_CHANNEL_PERMISSIONS = [
	PermissionFlagsBits.ViewChannel,
	PermissionFlagsBits.SendMessages,
	PermissionFlagsBits.EmbedLinks,
	PermissionFlagsBits.ManageMessages,
	PermissionFlagsBits.ManageChannels
];

export class HoneypotCommand extends Command {
	public constructor(context: Command.LoaderContext, options: Command.Options) {
		super(context, {
			...options,
			name: 'honeypot',
			description: 'Ban anyone who posts in a trap channel.'
		});
	}

	public override registerApplicationCommands(registry: Command.Registry) {
		registry.registerChatInputCommand((builder) =>
			builder
				.setName('honeypot')
				.setDescription('Ban anyone who posts in a trap channel')
				.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
				.setContexts(InteractionContextType.Guild)
				.addSubcommand((sub) =>
					sub
						.setName('set')
						.setDescription('Make a channel the honeypot and post the warning')
						.addChannelOption((option) =>
							option
								.setName('channel')
								.setDescription('Channel where any message gets the author banned')
								.addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
								.setRequired(true)
						)
				)
				.addSubcommand((sub) => sub.setName('disable').setDescription('Turn off the honeypot'))
				.addSubcommand((sub) => sub.setName('status').setDescription('Show the current honeypot channel'))
		);
	}

	public async chatInputRun(interaction: ChatInputCommandInteraction) {
		if (!interaction.inCachedGuild()) {
			return interaction.reply({ content: 'This command only works in a server.', flags: MessageFlags.Ephemeral });
		}
		// Default permissions can be overridden per server; enforce admin here too.
		if (!interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
			return interaction.reply({
				content: 'Only administrators can manage the honeypot.',
				flags: MessageFlags.Ephemeral
			});
		}

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		await honeypotStore.load(this.container.logger);

		const reply = await this.dispatch(interaction);
		await interaction.editReply({ content: reply });
	}

	private async dispatch(interaction: ChatInputCommandInteraction<'cached'>): Promise<string> {
		const { guild } = interaction;
		const current = honeypotStore.get(guild.id);

		switch (interaction.options.getSubcommand()) {
			case 'status':
				return current
					? `The honeypot is active in <#${current.channelId}>.`
					: 'No honeypot channel is set. Use `/honeypot set` to add one.';

			case 'disable':
				if (!current) return 'No honeypot channel is set.';
				await honeypotStore.delete(guild.id);
				await this.deleteWarning(guild, current);
				return `The honeypot in <#${current.channelId}> is disabled. Messages there no longer trigger bans.`;

			case 'set': {
				const channel = interaction.options.getChannel('channel', true, [
					ChannelType.GuildText,
					ChannelType.GuildAnnouncement
				]);
				const problem = this.checkPermissions(guild, channel);
				if (problem) return problem;

				const previousName = channel.name;
				const taken = new Set(guild.channels.cache.map((c) => c.name));
				await channel.setName(
					randomHoneypotChannelName(taken),
					`Honeypot set by ${interaction.user.tag}: randomized name`
				);

				const warning = await channel.send(buildHoneypotWarning());
				await honeypotStore.set(guild.id, { channelId: channel.id, messageId: warning.id, renamedAt: Date.now() });
				if (current && current.messageId !== warning.id) await this.deleteWarning(guild, current);

				this.container.logger.info(
					`[honeypot] ${interaction.user.tag} set the honeypot to #${channel.name} (was #${previousName}) in ${guild.name} (${guild.id}).`
				);
				return (
					`The honeypot is active in ${channel} (renamed from #${previousName}). Anyone without Manage Server who posts there will be banned ` +
					'and their messages from the last hour deleted.'
				);
			}

			default:
				return 'Unknown subcommand.';
		}
	}

	private checkPermissions(guild: Guild, channel: GuildTextBasedChannel): string | null {
		const me = guild.members.me;
		if (!me) return 'I could not check my permissions in this server. Try again shortly.';
		if (!me.permissions.has(PermissionFlagsBits.BanMembers)) {
			return 'I need the **Ban Members** permission to run a honeypot.';
		}
		const missing = channel.permissionsFor(me).missing(REQUIRED_CHANNEL_PERMISSIONS);
		if (missing.length) return `I am missing these permissions in ${channel}: ${missing.join(', ')}.`;
		return null;
	}

	private async deleteWarning(guild: Guild, entry: HoneypotEntry): Promise<void> {
		if (!entry.messageId) return;
		const channel = guild.channels.cache.get(entry.channelId);
		if (!channel?.isTextBased()) return;
		await channel.messages.delete(entry.messageId).catch(() => undefined);
	}
}
