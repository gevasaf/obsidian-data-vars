---
data: data/balance.json
---
# Snaky Dice Game: Design Doc

> [!info] How this doc works
> Values come from `data/balance.json` (the same file the game reads, named in `data` above).
> `{{dice.count}}` shows a value from it, and `{{round(dice.count * 3.5)}}` calculates one. Type `{{` to pick or create a value; Ctrl+click a value to edit it.
> `each` blocks build tables and lists from the data. Needs the **Data Vars** plugin.

## 1. The snake

The snake starts at {{snake.start_length}} segments and can grow to a maximum of {{snake.max_length}}.
Each apple adds {{snake.growth_per_apple}} segment.

## 2. Dice

Each turn the player rolls {{dice.count}} dice with {{dice.sides}} sides, and may reroll {{dice.rerolls_per_turn}} time per turn.

## 3. Vases

- **Small vase:** pick {{vases.small.picks_taken}} of {{vases.small.picks_offered}}. Chance each offer is common: {{pct(vases.small.common_chance)}}.
- **Big vase:** pick {{vases.big.picks_taken}} of {{vases.big.picks_offered}}. Chance each offer is common: {{pct(vases.big.common_chance)}}.

## 4. Shop

The shop shows {{shop.slots}} items. Rerolling the shop costs {{shop.reroll_cost}} coins.
If no item can be offered, the shop falls back to **{{shop.fallback_item}}**.

## 5. Items

All {{items.length}} items, cheapest first:

```each
for item in sortBy(items, "cost")
| # | Item | Cost | Rarity | Effect |
|---:|---|---:|---|---|
| {{index}} | {{item.name}} | {{item.cost}} | {{item.rarity}} | {{item.effect}} |
| | **Total** | **{{sum(items, "cost")}}** | | |
```

Common items only, as a list:

```each
for item in items.filter(i => i.rarity === "common")
- **{{item.name}}** ({{item.cost}} coins): {{item.effect}}
```

## 6. Derived numbers (math)

**Average dice total per roll**
$$\bar{T} = n \cdot \frac{s+1}{2}$$
= {{dice.count}} · ({{dice.sides}} + 1) / 2 = **{{round(dice.count * (dice.sides + 1) / 2)}}**

**Chance of all dice matching in a turn (with rerolls)**
$$P = 1 - \left(1 - \frac{1}{s^{\,n-1}}\right)^{r+1}$$
= 1 − (1 − 1 / {{dice.sides}}^{{dice.count - 1}})^{{dice.rerolls_per_turn + 1}} = **{{pct(1 - Math.pow(1 - 1 / Math.pow(dice.sides, dice.count - 1), dice.rerolls_per_turn + 1))}}**

**Apples needed to reach max length**
$$A = \left\lceil \frac{L_{max} - L_{start}}{g} \right\rceil$$
= ⌈({{snake.max_length}} − {{snake.start_length}}) / {{snake.growth_per_apple}}⌉ = **{{Math.ceil((snake.max_length - snake.start_length) / snake.growth_per_apple)}}**

**Big vase: chance of at least one non-common offer**
$$P = 1 - c^{\,k}$$
= 1 − {{vases.big.common_chance}}^{{vases.big.picks_offered}} = **{{pct(1 - Math.pow(vases.big.common_chance, vases.big.picks_offered))}}**

**Average item cost**
$$\bar{C} = \frac{1}{N}\sum_{i=1}^{N} c_i$$
= {{sum(items, "cost")}} / {{items.length}} = **{{round(avg(items, "cost"))}}**

## 7. Note for the build agent

Every `{{...}}` reads `data/balance.json`. When implementing, read these values from the JSON; never hardcode them in the Lua code.
