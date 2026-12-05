extends Node

func _ready() -> void:
	DCKit.register(
		"player.heal",
		func(ctx: DCContext) -> DCResult:
			var amount: Variant = await ctx.arg(0)

			if not amount is float and not amount is int:
				return DCResult.fail("Invalid amount. Expected a number.")

			var heal_amount := float(amount)

			if heal_amount <= 0.0:
					return DCResult.fail("Heal amount must be greater than zero.")

			player.heal(heal_amount)
			
			return DCResult.ok("Player healed by %s HP." % heal_amount)
		"Heals the player by the specified amount.",
		[
			DCDefinition.Param.new("amount")
				.describe("Amount of HP to restore.")
		]
	)
