# Archivio Shader WGSL Non Attivi

Questa directory raccoglie shader WGSL sperimentali o di prototipazione spostati fuori da `ts/src/shaders/` per evitare falsi negativi nella validazione automatica Naga e mantenere `ts/src/shaders/` allineato ai soli moduli attivamente usati o compilati dalla pipeline.

- `basic-binding-array.wgsl`: artefatto di design/prototipo per `binding_array` WebGPU (richiede estensioni non standard su molti browser; la rilevazione runtime asincrona e gestita da `detectSizedBindingArrays` in `ts/src/capabilities.ts`).
- `prefix-sum.wgsl`: prototipo di prefix sum Blelloch standalone (`CullPass` implementa gia la propria compattazione inline in `cull.wgsl`; i test CPU di riferimento restano in `ts/src/render/passes/prefix-sum.test.ts`).
