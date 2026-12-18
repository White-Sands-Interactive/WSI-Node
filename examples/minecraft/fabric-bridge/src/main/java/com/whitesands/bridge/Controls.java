package com.whitesands.bridge;

import net.minecraft.client.Minecraft;

/** Holds movement keys down the same way a player would, so the server sees ordinary input. */
final class Controls {
	private Controls() {}

	static void set(Minecraft mc, boolean forward, boolean jump) {
		mc.options.keyUp.setDown(forward);
		mc.options.keyJump.setDown(jump);
	}

	static void use(Minecraft mc, boolean down) {
		mc.options.keyUse.setDown(down);
	}

	static void release(Minecraft mc) {
		mc.options.keyUp.setDown(false);
		mc.options.keyJump.setDown(false);
		mc.options.keyUse.setDown(false);
		mc.options.keyAttack.setDown(false);
	}
}
