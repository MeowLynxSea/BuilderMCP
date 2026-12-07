import type { BlockEntity, BlockState, Position } from '../core/scene.ts';
import type {
  BlockAt,
  CatalogModel,
  ConnectedTextureSheet,
  DisplayTransform,
  FaceDirection,
  ItemTint,
  ModelElement,
  ModelFace,
  TextureMaterial,
  TextureResource,
  TransformStep,
} from './connected-textures.ts';
import type { DecodedTexture } from './texture-animation.ts';

export type {
  BlockAt,
  CatalogModel,
  ConnectedTextureSheet,
  DisplayTransform,
  FaceDirection,
  ItemTint,
  ModelElement,
  ModelFace,
  TextureMaterial,
  TextureResource,
  TransformStep,
};

/** The fluid a cell holds: which liquid it is, and how high it stands. */
export interface FluidState {
  type: string;
  height: number;
  standalone?: boolean;
}

/** The sprites a fluid is drawn with: its still and flowing textures, and its overlay. */
export interface FluidSprites {
  still: string;
  flow: string;
  overlay?: string | null;
  forceTranslucent: boolean;
}

/** One drawn face of a fluid surface. */
export interface FluidFace {
  direction: FaceDirection;
  texture: string;
  doubleSided?: boolean;
}

/** The geometry of the fluid in one cell, as the renderer builds it. */
export interface FluidGeometry {
  type: string;
  heights: number[];
  angle: number | null;
  faces: FluidFace[];
  sprites: FluidSprites;
}

/** A part of a block: one model of one cell, placed and turned. */
export interface ModelPart {
  key?: string;
  model?: CatalogModel;
  x?: number;
  y?: number;
  z?: number;
  uvlock?: boolean;
  marker?: boolean;
  placeholder?: boolean;
  fitThumbnail?: boolean;
  fluid?: FluidGeometry;
  tints?: ItemTint[];
  transforms?: TransformStep[];
}

/** What the fluid of a cell covers, as the occlusion code reads it. */
export interface FluidOcclusion {
  faces: Record<string, number>;
  solid: boolean;
  overlay: boolean;
}

/** The parts of the block catalog the rendering pipeline reads. */
export interface RenderCatalog {
  textures: Map<string, TextureResource>;
  connectedSheets: Map<string, ConnectedTextureSheet & { textures?: Map<string, Uint8Array> }>;
  textureMaterial(model: CatalogModel, value: string | undefined): TextureMaterial | null;
  parts(state: BlockState, pos: Position, entity?: BlockEntity, blockAt?: BlockAt): ModelPart[];
  itemParts(state: BlockState): ModelPart[];
  image(key: string | symbol): Promise<DecodedTexture | null>;
  textureImage(key: string | symbol): Promise<DecodedTexture>;
  animationTick(now?: number): number;
}
