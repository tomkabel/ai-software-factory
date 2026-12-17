# Architecture rubric

Rubric for the Architecture lens. Judge whether the change leaves the modules it touches **deeper**, **unchanged**, or
**shallower**.

## Vocabulary

- **Module.** Anything with an interface and an implementation: a function, file, package, crate, or service.
- **Interface.** Everything a caller must know to use the module correctly: signatures, invariants, ordering rules, error
  modes, required configuration, and wire or CLI contracts.
- **Depth.** Leverage at the interface: the amount of behavior a caller or test exercises per unit of interface it must
  learn. A deep module hides real complexity behind a small interface; a shallow module exposes an interface nearly as
  complex as its body. Depth is measured by caller leverage, never by line-count ratio.
- **Seam.** The place where behavior can vary without editing the caller.
- **Adapter.** A concrete implementation sitting at a seam that satisfies the interface.

## What to check

- **The deletion test.** Imagine deleting every new module, wrapper, helper, or abstraction. If complexity disappears,
  it is a pass-through layer: flag it. If complexity scatters across callers, it earns its keep.
- **One adapter is a hypothetical seam.** Two adapters mean a real seam. Flag a new trait, interface, factory, or
  abstraction layer introduced for a single implementation unless a test or recorded decision requires it.
- **Locality over spread.** Flag a rule copied into a second place, or stateful branching spread across callers that one
  module could own behind a smaller interface.
- **Internal seams vs external depth.** Small private helpers inside a module are fine; judge depth at the public
  interface callers and tests cross.
- **The interface is the test boundary.** Callers and tests should cross the same interface. Flag tests that reach into
  private internals or mirror implementation steps instead of observable behavior.
- **Design for testability.** Prefer accepting dependencies (clocks, readers, clients) at the boundary rather than
  creating hidden globals inside logic, and prefer returning computed results over performing side effects inside
  business rules.
- **Types over bare values.** Flag untyped maps, magic strings, or nullable combinations where a typed model would make
  invalid states unrepresentable.

Before calling an architectural choice wrong, check the decision records in `REPO.md`'s "References" section.
