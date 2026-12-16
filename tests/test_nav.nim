import std/unittest
import "../src/core/nav"

suite "an empty chain":
  test "nothing to go back or forward to":
    let h = initNavHistory()
    check h.len == 0
    check h.position == -1
    check h.current == ""
    check not h.canBack
    check not h.canForward
    check h.backTarget() == ""
    check h.forwardTarget() == ""

  test "stepping an empty chain does nothing":
    var h = initNavHistory()
    check not h.goBack()
    check not h.goForward()
    check h.position == -1

suite "opening documents":
  test "the first document has nowhere to go":
    var h = initNavHistory()
    h.push("/a.md")
    check h.current == "/a.md"
    check not h.canBack
    check not h.canForward

  test "a second document makes back available":
    var h = initNavHistory()
    h.push("/a.md")
    h.push("/b.md")
    check h.current == "/b.md"
    check h.canBack
    check not h.canForward
    check h.backTarget() == "/a.md"

  test "an empty path is not a document":
    var h = initNavHistory()
    h.push("")
    check h.len == 0

  test "the same file opened again is a separate entry":
    # A, B, A is a chain of three: back from the second A goes to B, not to
    # nowhere. The buttons walk where you have been, not which files you own.
    var h = initNavHistory()
    h.push("/a.md")
    h.push("/b.md")
    h.push("/a.md")
    check h.len == 3
    check h.chain == @["/a.md", "/b.md", "/a.md"]
    check h.backTarget() == "/b.md"
    h.goBack()
    check h.current == "/b.md"
    h.goBack()
    check h.current == "/a.md"
    check not h.canBack

suite "walking the chain":
  setup:
    var h = initNavHistory()
    h.push("/a.md")
    h.push("/b.md")
    h.push("/c.md")

  test "back walks to the start and stops there":
    check h.current == "/c.md"
    check h.goBack()
    check h.current == "/b.md"
    check h.goBack()
    check h.current == "/a.md"
    check not h.canBack
    check not h.goBack()
    check h.current == "/a.md"

  test "forward walks to the end and stops there":
    h.goBack()
    h.goBack()
    check h.canForward
    check h.goForward()
    check h.current == "/b.md"
    check h.goForward()
    check h.current == "/c.md"
    check not h.canForward
    check not h.goForward()

  test "reading a target does not move":
    check h.backTarget() == "/b.md"
    check h.backTarget() == "/b.md"
    check h.current == "/c.md"

suite "opening from part-way back rewrites the tail":
  test "everything ahead of the current position is forgotten":
    # Open A, B, C; walk all the way back to A; open D. B and C were on a branch
    # that was abandoned, so the chain is A, D and nothing else.
    var h = initNavHistory()
    h.push("/a.md")
    h.push("/b.md")
    h.push("/c.md")
    h.goBack()
    h.goBack()
    check h.current == "/a.md"
    h.push("/d.md")
    check h.chain == @["/a.md", "/d.md"]
    check h.current == "/d.md"
    check h.canBack
    check not h.canForward
    h.goBack()
    check h.current == "/a.md"

  test "opening from the middle keeps only what is behind it":
    var h = initNavHistory()
    for p in ["/a.md", "/b.md", "/c.md", "/d.md"]:
      h.push(p)
    h.goBack()  # on C
    h.push("/e.md")
    check h.chain == @["/a.md", "/b.md", "/c.md", "/e.md"]

suite "the chain is bounded":
  test "the oldest entries fall off once the cap is reached":
    var h = initNavHistory()
    for i in 0 .. MaxNavEntries + 4:
      h.push("/f" & $i & ".md")
    check h.len == MaxNavEntries
    check h.current == "/f" & $(MaxNavEntries + 4) & ".md"
    check h.position == MaxNavEntries - 1
    # The oldest survivor is still reachable, and back stops there.
    for _ in 1 ..< MaxNavEntries: h.goBack()
    check h.current == "/f5.md"
    check not h.canBack

suite "every entry has an id of its own":
  # The page remembers where you were in a document against the entry's id, so
  # the ids are what make Back land where you left off. They must tell apart
  # two visits to the same file, stay put while the chain is walked, and never
  # be handed out twice.

  test "an empty chain has no current id":
    var h = initNavHistory()
    check h.currentId == 0
    h.push("")
    check h.currentId == 0

  test "the same file opened twice gets two different ids":
    var h = initNavHistory()
    h.push("/a.md")
    h.push("/b.md")
    h.push("/a.md")
    let ids = h.entryIds
    check ids.len == 3
    check ids[0] > 0
    check ids[0] != ids[2]
    check ids[0] != ids[1] and ids[1] != ids[2]
    check h.currentId == ids[2]

  test "ids do not change as the chain is walked":
    var h = initNavHistory()
    h.push("/a.md")
    let a = h.currentId
    h.push("/b.md")
    let b = h.currentId
    h.push("/c.md")
    let c = h.currentId
    h.goBack()
    check h.currentId == b
    h.goBack()
    check h.currentId == a
    h.goForward()
    check h.currentId == b
    h.goForward()
    check h.currentId == c
    check h.entryIds == @[a, b, c]

  test "opening from part-way back gives a brand-new id, not an abandoned one":
    var h = initNavHistory()
    h.push("/a.md")
    let a = h.currentId
    h.push("/b.md")
    let b = h.currentId
    h.push("/c.md")
    let c = h.currentId
    h.goBack()
    h.goBack()
    # B and C are dropped. D must not inherit either of their ids, or a place
    # remembered for B would be restored in D.
    h.push("/d.md")
    let d = h.currentId
    check d != a and d != b and d != c
    check d > c
    check h.entryIds == @[a, d]
    # ...and opening B again is a new visit too, not the abandoned one.
    h.push("/b.md")
    check h.currentId != b
    check h.entryIds.len == 3

  test "dropping the oldest at the cap keeps every id with its own path":
    var h = initNavHistory()
    var idOf: seq[(string, int)]
    for i in 0 .. MaxNavEntries + 4:
      let p = "/f" & $i & ".md"
      h.push(p)
      idOf.add((p, h.currentId))
    check h.entryIds.len == h.chain.len
    check h.chain.len == MaxNavEntries
    # The five oldest fell off, and each survivor still has the id it was
    # pushed with.
    for k in 0 ..< h.chain.len:
      check h.chain[k] == idOf[k + 5][0]
      check h.entryIds[k] == idOf[k + 5][1]
    check h.currentId == idOf[^1][1]
    # Walking all the way back still reports the id that goes with each path.
    for _ in 1 ..< MaxNavEntries: h.goBack()
    check h.current == "/f5.md"
    check h.currentId == idOf[5][1]
    # And a push after the drop is still new.
    h.push("/fresh.md")
    check h.currentId > idOf[^1][1]

  test "a chain nobody initialised still numbers its entries from 1":
    # The app keeps its chain in a plain object field, which starts out
    # zeroed rather than from initNavHistory.
    var h: NavHistory
    check h.currentId == 0
    h.push("/a.md")
    check h.currentId == 1
    h.push("/b.md")
    check h.entryIds == @[1, 2]
