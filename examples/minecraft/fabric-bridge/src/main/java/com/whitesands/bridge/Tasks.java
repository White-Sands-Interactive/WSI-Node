package com.whitesands.bridge;

import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.commands.arguments.EntityAnchorArgument;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.Vec3;

import java.util.List;
import java.util.function.Predicate;

/** The long-running actions, each advanced one game tick at a time by {@link TaskRunner}. */
final class Tasks {
	private Tasks() {}

	static final double REACH = 4.0;

	/** Walk along an A* path to the first standable position that satisfies the goal. */
	static final class Walk implements TaskRunner.Task {
		private final Predicate<BlockPos> goal;
		private final BlockPos towards;
		private List<BlockPos> path;
		private int index;
		private int ticksSinceProgress;
		private int replans;

		Walk(Predicate<BlockPos> goal, BlockPos towards) {
			this.goal = goal;
			this.towards = towards;
		}

		@Override
		public JsonObject tick(Minecraft mc) {
			LocalPlayer player = mc.player;
			if (path == null) plan(mc);
			if (index >= path.size()) return done(player);

			BlockPos node = path.get(index);
			Vec3 p = player.position();
			double dx = node.getX() + 0.5 - p.x, dz = node.getZ() + 0.5 - p.z;
			double flat = Math.hypot(dx, dz);
			if (flat < 0.35 && Math.abs(p.y - node.getY()) < 1.2) {
				index++;
				ticksSinceProgress = 0;
				if (index >= path.size()) return done(player);
				return null;
			}
			player.setYRot((float) Math.toDegrees(Math.atan2(-dx, dz)));
			player.setXRot(0);
			boolean climb = node.getY() > p.y + 0.5;
			boolean stuck = ++ticksSinceProgress > 30;
			Controls.set(mc, true, climb || stuck);
			if (ticksSinceProgress > 100) {
				if (replans++ >= 2) throw new IllegalStateException("Got stuck on the way");
				path = null; // try a fresh path from where we are now
				ticksSinceProgress = 0;
			}
			return null;
		}

		private void plan(Minecraft mc) {
			BlockPos start = mc.player.blockPosition();
			path = PathFinder.find(mc.level, start, goal, towards);
			index = 0;
			if (path == null) {
				throw new IllegalStateException("No path to (" + towards.getX() + ", " + towards.getY() + ", " + towards.getZ() + ")");
			}
		}

		private static JsonObject done(LocalPlayer player) {
			JsonObject o = new JsonObject();
			o.add("position", BridgeServer.vec(player.position()));
			return o;
		}
	}

	/** Break one block the player can already reach. */
	static final class Dig implements TaskRunner.Task {
		private final BlockPos pos;
		private String name;
		private Direction face;
		private int ticks;

		Dig(BlockPos pos) {
			this.pos = pos;
		}

		@Override
		public JsonObject tick(Minecraft mc) {
			LocalPlayer player = mc.player;
			BlockState state = mc.level.getBlockState(pos);
			Vec3 center = Vec3.atCenterOf(pos);
			if (name == null) {
				if (state.isAir()) throw new IllegalStateException("Nothing to break at " + pos.toShortString());
				if (player.getEyePosition().distanceTo(center) > REACH + 0.5) throw new IllegalStateException(name(state) + " is out of reach");
				name = name(state);
				Vec3 d = player.getEyePosition().subtract(center);
				face = Direction.getApproximateNearest(d.x, d.y, d.z);
				player.lookAt(EntityAnchorArgument.Anchor.EYES, center);
				mc.gameMode.startDestroyBlock(pos, face);
				return null;
			}
			if (state.isAir()) {
				JsonObject o = new JsonObject();
				o.addProperty("broke", name);
				return o;
			}
			if (++ticks > 300) throw new IllegalStateException("Could not break " + name);
			player.lookAt(EntityAnchorArgument.Anchor.EYES, center);
			mc.gameMode.continueDestroyBlock(pos, face);
			return null;
		}

		@Override
		public void cancel(Minecraft mc) {
			if (mc.gameMode != null && mc.gameMode.isDestroying()) mc.gameMode.stopDestroyBlock();
		}
	}

	/** Select food in the hotbar and hold "use" until it is eaten. */
	static final class Eat implements TaskRunner.Task {
		private int startFood = -1;
		private int startCount;
		private int slot = -1;
		private String food;
		private int ticks;

		@Override
		public JsonObject tick(Minecraft mc) {
			LocalPlayer player = mc.player;
			if (slot < 0) {
				for (int i = 0; i < 9; i++) {
					ItemStack stack = player.getInventory().getItem(i);
					if (!stack.isEmpty() && stack.get(DataComponents.FOOD) != null) {
						slot = i;
						break;
					}
				}
				if (slot < 0) throw new IllegalStateException("No food in the hotbar");
				player.getInventory().setSelectedSlot(slot);
				ItemStack stack = player.getInventory().getItem(slot);
				food = BuiltInRegistries.ITEM.getKey(stack.getItem()).getPath();
				startCount = stack.getCount();
				startFood = player.getFoodData().getFoodLevel();
				return null;
			}
			ItemStack stack = player.getInventory().getItem(slot);
			if (stack.getCount() < startCount || stack.isEmpty() || player.getFoodData().getFoodLevel() > startFood) {
				JsonObject o = new JsonObject();
				o.addProperty("ate", food);
				o.addProperty("food", player.getFoodData().getFoodLevel());
				return o;
			}
			if (++ticks > 100) throw new IllegalStateException("Could not eat " + food);
			Controls.use(mc, true);
			return null;
		}
	}

	static String name(BlockState state) {
		return BuiltInRegistries.BLOCK.getKey(state.getBlock()).getPath();
	}
}
