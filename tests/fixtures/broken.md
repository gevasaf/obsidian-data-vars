---
data: data/balance.json
---
# Broken on purpose

Typo in a path: {{dice.cont}}.
Not a function: {{rounnd(dice.count)}}.
Fine: {{dice.count}} and {{items.length}}.
Ignored in code: `{{nope}}` and in math $x = {{nope}}$.

```each
item in items
- {{item.name}}
```

```each
for item in items
- {{item.nmae}} costs {{item.cost}}
```

```js
const ignored = "{{nope}}";
```
