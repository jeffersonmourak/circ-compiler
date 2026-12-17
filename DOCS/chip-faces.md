# Chip Faces

A module drawn as a chip on the playground's Live canvas can show a display in place of its box. The display is a **face**. A face reads the module's ports and draws what they carry: a lit digit, a number, a grid of dots. The circuit does not change. A face is a way of looking at a module, kept beside the project and never written into a `.circ` file or a compiled `.wasm`.

## The three faces

| Face | Name | Ports it reads | Options |
| --- | --- | --- | --- |
| Seven-segment digit | `seven-segment` | `seg[7]`, and `dp` if the module has it | none |
| Number readout | `number` | `value`, 1 to 64 bits wide | `base`: `dec`, `hex` or `bin` |
| Dot matrix | `dot-matrix` | `px`, 1 to 64 bits wide | `columns`: dots in a row |

**Seven-segment digit.** Bit 0 of `seg` lights segment a, bit 1 segment b, and so on to bit 6, segment g. The segments run clockwise from the top, with g in the middle: `seg = 0x4F` lights a, b, c, d and g, and the digit reads 3. `dp` lights the decimal point. A module with no `dp` port shows the digit without it.

**Number readout.** The face prints `value` as a number. `base` chooses decimal, hexadecimal or binary; decimal is the default. A decimal value with any undefined bit shows as `?` throughout; hexadecimal and binary mark only the digits that hold one.

**Dot matrix.** Each bit of `px` is one dot. Bit 0 is the top-left dot, and the bits fill each row from left to right. `columns` sets the dots in a row; without it the face draws the squarest grid the width allows. A 35-bit `px` with `columns` 5 is a matrix five dots wide and seven tall.

A face reads a port of either direction. An `output[8] q` can feed a number readout as well as an `input[8] q` can.

## Attaching a face

Open the Bench, the column to the right of the canvas, and go to its **Faces** section. The section lists every file of the project but the entry file, since a face goes on a module and the entry file is the circuit that holds the chips.

1. Pick a face for the file. Every chip made from that file draws it.
2. If the module names its ports differently, fill in the port map (below).
3. Set the face's options.

**Show the face** switches the display off and on without detaching it. A double-click on the chip does the same. The switch belongs to the module: every chip made from the file follows it.

Faces are stored in the browser with the project. They follow it through a duplicate, a fork and a file rename, and leave with it when it is deleted.

## The port map

A face asks for ports by its own names. A module that uses other names binds through a map from the face's port to the module's. An output register whose value leaves on `q` shows a number readout once `value` reads `q`:

```
value reads  q
```

The section offers the module's own ports as it lists each face port. A port left unchosen binds by the face's name.

When a face cannot bind, the chip keeps its plain box, ringed, with the reason on a plate beneath it. The plate is no wider than the box. The section says the same beside the file:

| Message | Cause |
| --- | --- |
| `number: needs value[1..64]` | The module has no port of that name. Map it. |
| `seven-segment: q is 8 bits wide, needs 7` | The port exists and has the wrong width. |

## A display module

A display module exists to be looked at: it takes inputs and has no logic. The compiler warns of an input that nothing reads (`W001`), so the module must consume each one. An `led` does that and adds nothing else:

```circ
// digit.circ
input[7] seg
input dp
led[7] lit(in=seg)
led point(in=dp)
```

```circ
// main.circ
import digit "digit.circ"
input[7] seg
input dp
digit d(seg=seg, dp=dp)
```

Attach `seven-segment` to `digit.circ`, and `d` draws as a digit. The same pattern serves a readout (`input[8] value`, `led[8] lit(in=value)`) and a matrix (`input[35] px`, `led[35] lit(in=px)`).

A module that already does work needs no such wrapper. Attach the face to it and map the port that carries the value.

## Share links

A Share link carries the project's faces in a `face` key, in plain text:

```
&face=<file>:<face>[,<token>…][;<file>:<face>…]
```

Each token after the face name is one of three things:

| Token | Meaning |
| --- | --- |
| `<face port>~<module port>` | one entry of the port map |
| `<option>=<value>` | one option |
| `off` | the face is attached and switched off |

Files and tokens are sorted, and an option at its default is left out, so the same faces always make the same text. `&face=count.circ:number,value~q,base=hex;digit.circ:seven-segment` attaches a hexadecimal readout to `count.circ`, reading `q`, and a digit to `digit.circ`.

The key counts toward the link's 16,384-character cap with the rest. A project with no faces makes a link with no `face` key: the link is the one it made before faces existed. A link that names a face, a file or an option the playground does not know still opens; what is unknown is ignored.

## Agents

`circ_get_status` reports the faces under `configuration.workbench.faces`: a `revision`, the names in `available`, and one entry per module that has a face, with its ports, options, whether it is shown, and its `state` (`shown`, `hidden` or `problem`). A face that cannot bind carries the same message the section shows, in `problem`.

`circ_set_module_face` attaches, replaces or removes a face. It takes the project, the target epoch, the faces revision it read, the file, and the face name or `null`. `ports`, `options` and `shown` are optional. A stale revision returns `FACE_CONFLICT`. A face that cannot bind is still attached, and the result says why. `circ_create_share_link` includes the faces.

## Limits

- **A face shows on a chip of the entry file only.** A module nested inside another module is not drawn on the Live canvas, so its face is not visible. Attach the face to the module the entry file instantiates.
- **Three faces.** A screen backed by a memory and a face drawn by the reader's own code are not built.
- **The Live canvas only.** The Schematic view and `--preview` draw the box.
