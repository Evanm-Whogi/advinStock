import { Events, Listener } from '@sapphire/framework';
import { honeypotStore, startHoneypotRotation } from '../lib/honeypot';
import { onShutdown } from '../lib/lifecycle';

export class ReadyHoneypotRotationListener extends Listener<typeof Events.ClientReady> {
	public constructor(context: Listener.LoaderContext, options: Listener.Options) {
		super(context, {
			...options,
			event: Events.ClientReady,
			once: true
		});
	}

	public run() {
		onShutdown(startHoneypotRotation(this.container.client, honeypotStore, this.container.logger));
	}
}
