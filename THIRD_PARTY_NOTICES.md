# Third-party notices

Selected React primitives, Markdown rendering, layout styles and small utilities in `web/shared/` and `src/shared/` derive from DeepSeek Harness, Copyright (c) 2026 DeepSeek, under the [MIT license](licenses/DeepSeek-MIT.txt). They are maintained by this project without DSH/Cordis dependencies. The upstream brand logo is not used.

Installed npm and Python dependencies retain their distributed licenses. SVG artwork and brand icons retain the notices in their source modules and the Simple Icons package. Optional model resources are provisioned separately under their providers' terms; no model weights or personal voice recordings are distributed here.

The development repository retains immutable historical Session fixtures and their attribution. Stable source releases use independently authored synthetic replay fixtures with a separate provenance and hash inventory.

`src/resources/persona-tokenizer.json.gz` contains vocabulary and merge metadata from DeepSeek-V4.1-Flash-1017 at revision `1bae0e1088993b9b82de08f59de5be5a34e42170`, Copyright DeepSeek, under [MIT](licenses/persona-tokenizer-MIT.txt). The uncompressed SHA-256 is `c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b`. This is text tokenization metadata without model parameters. `@huggingface/tokenizers` 0.2.0 supplies the local JavaScript implementation and retains its distributed license.
