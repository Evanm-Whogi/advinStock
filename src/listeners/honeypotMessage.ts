import { Events, Listener } from '@sapphire/framework';
import type { Message } from 'discord.js';
import { handleHoneypotMessage, honeypotStore } from '../lib/honeypot';

export class HoneypotMessageListener extends Listener<typeof Events.MessageCreate> {
	public constructor(context: Listener.LoaderContext, options: Listener.Options) {
		super(context, {
			...options,
			event: Events.MessageCreate
		});
	}

	public async run(message: Message) {
		await handleHoneypotMessage(message, honeypotStore, this.container.logger);
	}
}
