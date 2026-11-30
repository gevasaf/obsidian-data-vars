---
data: data/balance.json
---
Before: {{start}}

```define
start = snake.start_length   // the snake's length at the beginning
avgRoll = round(dice.count * (dice.sides + 1) / 2)
unused = 5
```

Start {{start}}, average {{avgRoll}}, double {{avgRoll * 2}}.

```define
start = snake.max_length
dice = 3
```

Now start is {{start}}.
```each
for item in items.filter(i => i.cost < start)
- {{item.name}}
```
