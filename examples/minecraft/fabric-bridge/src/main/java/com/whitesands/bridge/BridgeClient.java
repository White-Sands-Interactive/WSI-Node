package com.whitesands.bridge;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientLifecycleEvents;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.fabricmc.fabric.api.client.message.v1.ClientReceiveMessageEvents;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * White Sands bridge: lets the Node example (examples/minecraft, MC_BRIDGE=...) drive this client.
 * Opens an HTTP port on 127.0.0.1 only (WSI_BRIDGE_PORT, default 25580). Nothing listens on other interfaces.
 */
public class BridgeClient implements ClientModInitializer {
	public static final Logger LOG = LoggerFactory.getLogger("wsi-bridge");
	static final ChatLog CHAT = new ChatLog();
	static final TaskRunner TASKS = new TaskRunner();
	private static final Pattern PLAIN_CHAT = Pattern.compile("^<([A-Za-z0-9_]{1,16})> (.*)$");

	@Override
	public void onInitializeClient() {
		ClientTickEvents.END_CLIENT_TICK.register(TASKS::tick);

		ClientReceiveMessageEvents.CHAT.register((message, signed, sender, params, receivedAt) -> {
			String from = sender != null ? sender.name() : "?";
			String text = signed != null ? signed.signedContent() : message.getString();
			CHAT.add(from, text);
		});
		// Servers without secure chat can deliver player chat as plain "<name> text" system messages.
		ClientReceiveMessageEvents.GAME.register((message, overlay) -> {
			if (overlay) return;
			Matcher m = PLAIN_CHAT.matcher(message.getString());
			if (m.matches()) CHAT.add(m.group(1), m.group(2));
		});

		// An AI-driven client should keep playing when its window is in the background.
		ClientLifecycleEvents.CLIENT_STARTED.register(mc -> mc.options.pauseOnLostFocus = false);

		int port = 25580;
		String env = System.getenv("WSI_BRIDGE_PORT");
		if (env != null && !env.isBlank()) port = Integer.parseInt(env.trim());
		try {
			new BridgeServer(port).start();
			LOG.info("White Sands bridge listening on http://127.0.0.1:{}", port);
		} catch (Exception e) {
			LOG.error("White Sands bridge could not open port {}", port, e);
		}
	}
}
