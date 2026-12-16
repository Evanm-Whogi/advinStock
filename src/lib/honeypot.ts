import { EmbedBuilder, PermissionFlagsBits, type Message } from 'discord.js';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getConfig } from './config';
import { writeJsonAtomic } from './persistence';

export type HoneypotEntry = Readonly<{ channelId: string; messageId: string | null }>;

type Logger = { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };

/** Seconds of the offender's recent messages Discord deletes server-wide when banning. */
export const HONEYPOT_DELETE_MESSAGE_SECONDS = 3600;
export const HONEYPOT_BAN_REASON = 'Honeypot: sent a message in the honeypot channel';

export const honeypotStatePath = (snapshotPath: string): string => join(dirname(snapshotPath), 'honeypot.json');

export function buildHoneypotWarning() {
	return {
		embeds: [
			new EmbedBuilder()
				.setColor(0xed4245)
				.setTitle('⚠️ Honeypot channel: do not send messages here')
				.setDescription(
					'This channel is a trap for spam bots and compromised accounts, which post the same ' +
						'scam messages into every channel they can see. Real members have no reason to post here.'
				)
				.addFields(
					{
						name: '🚫 Automatic ban',
						value: '**Anyone who sends a message in this channel is banned immediately.** No warnings, no exceptions.'
					}
				)
				.setFooter({ text: 'Do not reply to or test this message.' })
		],
		allowedMentions: { parse: [] as never[] }
	};
}

/** Per-guild honeypot channels, persisted next to the stock snapshot. */
export class HoneypotStore {
	private readonly entries = new Map<string, HoneypotEntry>();
	private loading: Promise<void> | null = null;
	private writes: Promise<void> = Promise.resolve();

	public constructor(private readonly path: () => string = () => honeypotStatePath(getConfig().snapshotPath)) {}

	public load(logger?: Logger): Promise<void> {
		return (this.loading ??= this.read(logger));
	}

	public get(guildId: string): HoneypotEntry | undefined {
		return this.entries.get(guildId);
	}

	public async set(guildId: string, entry: HoneypotEntry): Promise<void> {
		this.entries.set(guildId, Object.freeze({ ...entry }));
		await this.persist();
	}

	public async delete(guildId: string): Promise<void> {
		if (this.entries.delete(guildId)) await this.persist();
	}

	private async read(logger?: Logger): Promise<void> {
		try {
			const parsed = JSON.parse(await readFile(this.path(), 'utf8')) as unknown;
			if (!parsed || typeof parsed !== 'object') return;
			for (const [guildId, value] of Object.entries(parsed)) {
				const entry = value as Partial<HoneypotEntry> | null;
				if (!entry || typeof entry.channelId !== 'string') continue;
				const messageId = typeof entry.messageId === 'string' ? entry.messageId : null;
				// Keep entries changed while the file was being read.
				if (!this.entries.has(guildId))
					this.entries.set(guildId, Object.freeze({ channelId: entry.channelId, messageId }));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger?.warn('[honeypot] Could not read state', error);
		}
	}

	private persist(): Promise<void> {
		const write = this.writes.then(() => writeJsonAtomic(this.path(), Object.fromEntries(this.entries)));
		this.writes = write.catch(() => undefined);
		return write;
	}
}

export const honeypotStore = new HoneypotStore();

const pendingBans = new Set<string>();

export type HoneypotResult = 'ignored' | 'exempt' | 'banned' | 'failed';

/** Ban the author of a message posted in their guild's honeypot channel. */
export async function handleHoneypotMessage(
	message: Message,
	store: HoneypotStore,
	logger: Logger
): Promise<HoneypotResult> {
	if (!message.inGuild() || message.webhookId || message.system) return 'ignored';
	if (message.author.id === message.client.user?.id) return 'ignored';

	await store.load(logger);
	if (store.get(message.guildId)?.channelId !== message.channelId) return 'ignored';

	const { guild, author } = message;
	const member = message.member ?? (await guild.members.fetch(author.id).catch(() => null));
	// Staff can post (e.g. to test or explain) without banning themselves.
	if (author.id === guild.ownerId || member?.permissions.has(PermissionFlagsBits.ManageGuild)) return 'exempt';

	const key = `${guild.id}:${author.id}`;
	if (pendingBans.has(key)) return 'banned';
	pendingBans.add(key);
	try {
		if (member && !member.bannable) throw new Error('Member is above the bot in the role hierarchy.');
		await guild.members.ban(author.id, {
			deleteMessageSeconds: HONEYPOT_DELETE_MESSAGE_SECONDS,
			reason: HONEYPOT_BAN_REASON
		});
		logger.info(`[honeypot] Banned ${author.tag} (${author.id}) in ${guild.name} (${guild.id}).`);
		// Messages sent before the ban landed may still arrive; ban only once.
		setTimeout(() => pendingBans.delete(key), 10_000).unref();
		return 'banned';
	} catch (error) {
		pendingBans.delete(key);
		logger.error(`[honeypot] Could not ban ${author.tag} (${author.id}) in ${guild.id}`, error);
		await message.delete().catch(() => undefined);
		return 'failed';
	}
}
