const EventEmitter = require('events');

const hull = require('@turbowarp/ancient-hull.js');
const twgl = require('twgl.js');

const SVGRenderer = require('@turbowarp/scratch-svg-renderer');
const Skin = require('./Skin');
const BitmapSkin = require('./BitmapSkin');
const Drawable = require('./Drawable');
const Rectangle = require('./Rectangle');
const PenSkin = require('./PenSkin');
const ViewportSkin = require('./ViewportSkin');
const ParticleSkin = require('./ParticleSkin');
const TileSkin = require('./TileSkin');
const RenderConstants = require('./RenderConstants');
const ShaderManager = require('./ShaderManager');
const SVGSkin = require('./SVGSkin');
const TextBubbleSkin = require('./TextBubbleSkin');
const EffectTransform = require('./EffectTransform');
const CanvasMeasurementProvider = require('./util/canvas-measurement-provider');
const log = require('./util/log');

const __isTouchingDrawablesPoint = twgl.v3.create();
const __candidatesBounds = new Rectangle();
const __fenceBounds = new Rectangle();
const __touchingColor = new Uint8ClampedArray(4);
const __blendColor = new Uint8ClampedArray(4);

// More pixels than this and we give up to the GPU and take the cost of readPixels
// Width * Height * Number of drawables at location
const __cpuTouchingColorPixelCount = 4e4;

/**
 * @callback RenderWebGL#idFilterFunc
 * @param {int} drawableID The ID to filter.
 * @return {bool} True if the ID passes the filter, otherwise false.
 */

/**
 * Maximum touch size for a picking check.
 * @todo Figure out a reasonable max size. Maybe this should be configurable?
 * @type {Array<int>}
 * @memberof RenderWebGL
 */
const MAX_TOUCH_SIZE = [3, 3];

/**
 * Passed to the uniforms for mask in touching color
 */
const MASK_TOUCHING_COLOR_TOLERANCE = 2;

/**
 * Maximum number of pixels in either dimension of "extracted drawable" data
 * @type {int}
 */
const MAX_EXTRACTED_DRAWABLE_DIMENSION = 2048;

/**
 * Determines if the mask color is "close enough" (only test the 6 top bits for
 * each color).  These bit masks are what scratch 2 used to use, so we do the same.
 * @param {Uint8Array} a A color3b or color4b value.
 * @param {Uint8Array} b A color3b or color4b value.
 * @returns {boolean} If the colors match within the parameters.
 */
const maskMatches = (a, b) => (
    // has some non-alpha component to test against
    a[3] > 0 &&
    (a[0] & 0b11111100) === (b[0] & 0b11111100) &&
    (a[1] & 0b11111100) === (b[1] & 0b11111100) &&
    (a[2] & 0b11111100) === (b[2] & 0b11111100)
);

/**
 * Determines if the given color is "close enough" (only test the 5 top bits for
 * red and green, 4 bits for blue).  These bit masks are what scratch 2 used to use,
 * so we do the same.
 * @param {Uint8Array} a A color3b or color4b value.
 * @param {Uint8Array} b A color3b or color4b value / or a larger array when used with offsets
 * @param {number} offset An offset into the `b` array, which lets you use a larger array to test
 *                  multiple values at the same time.
 * @returns {boolean} If the colors match within the parameters.
 */
const colorMatches = (a, b, offset) => (
    (a[0] & 0b11111000) === (b[offset + 0] & 0b11111000) &&
    (a[1] & 0b11111000) === (b[offset + 1] & 0b11111000) &&
    (a[2] & 0b11110000) === (b[offset + 2] & 0b11110000)
);

// Loading text wrapper takes a while because of some of its dependencies, so only do so when needed.
let _TextWrapper;
const lazilyLoadTextWrapper = () => {
    if (!_TextWrapper) {
        _TextWrapper = require('./util/text-wrapper');
    }
    return _TextWrapper;
};

const RENDERER_CSS = `.scratch-render-overlays {
    position: absolute;
    top: 0;
    left: 0;
    pointer-events: none;
    overflow: hidden;
}
.scratch-render-overlays > * {
    position: absolute;
    top: 0;
    left: 0;
}
`;

let _stylesheet;
const loadStyles = () => {
    if (!_stylesheet) {
        _stylesheet = document.createElement('style');
        _stylesheet.textContent = RENDERER_CSS;
        _stylesheet.className = 'scratch-render-styles';
        document.head.appendChild(_stylesheet);
    }
};


class RenderWebGL extends EventEmitter {
    /**
     * Check if this environment appears to support this renderer before attempting to create an instance.
     * Catching an exception from the constructor is also a valid way to test for (lack of) support.
     * @param {canvas} [optCanvas] - An optional canvas to use for the test. Otherwise a temporary canvas will be used.
     * @returns {boolean} - True if this environment appears to support this renderer, false otherwise.
     */
    static isSupported (optCanvas) {
        try {
            optCanvas = optCanvas || document.createElement('canvas');
            const options = {
                alpha: true,
                stencil: true,
                antialias: false,
                powerPreference: RenderWebGL.powerPreference
            };
            // Don't use twgl's getContext here because it will spend a few milliseconds enabling extensions
            // on a context that won't get used.
            return !!(
                optCanvas.getContext('webgl2', options) ||
                optCanvas.getContext('webgl', options) ||
                optCanvas.getContext('experimental-webgl', options)
            );
        } catch (e) {
            return false;
        }
    }

    /**
     * Ask TWGL to create a rendering context with the attributes used by this renderer.
     * @param {canvas} canvas - attach the context to this canvas.
     * @returns {WebGLRenderingContext} - a TWGL rendering context (backed by either WebGL 1.0 or 2.0).
     * @private
     */
    static _getContext (canvas) {
        const contextAttribs = {
            alpha: true,
            stencil: true,
            antialias: false,
            powerPreference: RenderWebGL.powerPreference
        };
        return twgl.getContext(canvas, contextAttribs);
    }

    /**
     * Create a renderer for drawing Scratch sprites to a canvas using WebGL.
     * Coordinates will default to Scratch 2.0 values if unspecified.
     * The stage's "native" size will be calculated from the these coordinates.
     * For example, the defaults result in a native size of 480x360.
     * Queries such as "touching color?" will always execute at the native size.
     * @see RenderWebGL#setStageSize
     * @see RenderWebGL#resize
     * @param {canvas} canvas The canvas to draw onto.
     * @param {int} [xLeft=-240] The x-coordinate of the left edge.
     * @param {int} [xRight=240] The x-coordinate of the right edge.
     * @param {int} [yBottom=-180] The y-coordinate of the bottom edge.
     * @param {int} [yTop=180] The y-coordinate of the top edge.
     * @constructor
     * @listens RenderWebGL#event:NativeSizeChanged
     */
    constructor (canvas, xLeft, xRight, yBottom, yTop) {
        super();

        /** @type {WebGLRenderingContext} */
        const gl = this._gl = RenderWebGL._getContext(canvas);
        if (!gl) {
            throw new Error('Could not get WebGL context: this browser or environment may not support WebGL.');
        }

        /** @type {RenderWebGL.UseGpuModes} */
        this._useGpuMode = RenderWebGL.UseGpuModes.Automatic;

        /** @type {Drawable[]} */
        this._allDrawables = [];

        /** @type {Skin[]} */
        this._allSkins = [];

        /** @type {Array<int>} */
        this._drawList = [];

        // A list of layer group names in the order they should appear
        // from furthest back to furthest in front.
        /** @type {Array<String>} */
        this._groupOrdering = [];

        this.cameraState = {
            x: 0,
            y: 0,
            dir: 0,
            sin: 0,
            cos: 1,
            zoom: 1,
            width: 240,
            height: 180,
        };

        /**
         * @typedef LayerGroup
         * @property {int} groupIndex The relative position of this layer group in the group ordering
         * @property {int} drawListOffset The absolute position of this layer group in the draw list
         * This number gets updated as drawables get added to or deleted from the draw list.
         */

        // Map of group name to layer group
        /** @type {Object.<string, LayerGroup>} */
        this._layerGroups = {};

        /** @type {int} */
        this._nextDrawableId = RenderConstants.ID_NONE + 1;

        /** @type {int} */
        this._nextSkinId = RenderConstants.ID_NONE + 1;

        /** @type {module:twgl/m4.Mat4} */
        this._projection = twgl.m4.identity();

        /** @type {ShaderManager} */
        this._shaderManager = new ShaderManager(gl);

        /** @type {any} */
        this._regionId = null;

        /** @type {function} */
        this._exitRegion = null;

        /**
         * Reused by each stamp to avoid allocations.
         * @type {module:twgl/m4.Mat4}
         */
        this._stampProjection = twgl.m4.identity();

        /** @type {object} */
        this._backgroundDrawRegionId = {
            enter: () => this._enterDrawBackground(),
            exit: () => this._exitDrawBackground()
        };

        /** @type {Array.<snapshotCallback>} */
        this._snapshotCallbacks = [];

        /** @type {Array<number>} */
        // Don't set this directly-- use setBackgroundColor so it stays in sync with _backgroundColor3b
        this._backgroundColor4f = [0, 0, 0, 1];

        /** @type {Uint8ClampedArray} */
        // Don't set this directly-- use setBackgroundColor so it stays in sync with _backgroundColor4f
        this._backgroundColor3b = new Uint8ClampedArray(3);

        // tw: track id of pen skin
        this._penSkinId = null;
        this._cameraLockedPen = true;
        this._penDrawablesCameraX = null;
        this._penDrawablesCameraY = null;
        this._cameraLockedPenPoints = null;
        this._penLastCameraBySkin = Object.create(null);
        this._sceneViewportSkinId = null;

        this.useHighQualityRender = false;

        this.offscreenTouching = false;

        this.dirty = true;

        /**
         * Element that contains all overlays.
         * @type {HTMLElement}
         */
        this.overlayContainer = document.createElement('div');
        this.overlayContainer.className = 'scratch-render-overlays';

        /**
         * @type {Array<{container: HTMLElement; userElement: HTMLElement; mode: string;}>}
         */
        this._overlays = [];

        loadStyles();

        this._createGeometry();

        this.on(RenderConstants.Events.NativeSizeChanged, this.onNativeSizeChanged);

        gl.canvas.addEventListener('webglcontextlost', () => {
            this.emit(RenderConstants.Events.ContextLost);
        });

        this.setBackgroundColor(1, 1, 1);
        this.setStageSize(xLeft || -240, xRight || 240, yBottom || -180, yTop || 180);
        this.resize(this._nativeSize[0], this._nativeSize[1]);

        gl.disable(gl.DEPTH_TEST);
        /** @todo disable when no partial transparency? */
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        /**
         * Whether projects should be able to access the contents of private skins such as webcams.
         * If set to false, routines such as isTouchingColor will ignore private skins.
         * Private skins will still be rendered on the canvas regardless of this setting.
         * This is set to true by default for compatibility with vanilla Scratch.
         * @type {boolean}
         */
        this.allowPrivateSkinAccess = true;

        /**
         * Suggested maximum texture size in texels. This is not a hard limit.
         * Defualt value is same as Scratch's SVGSkin max.
         * @type {number}
         */
        this.maxTextureDimension = 2048;

        /**
         * Custom fonts, used by SVGs. Maps font families to their @font-face statement.
         * Do not modify directly -- use {@link setCustomFonts}.
         * @type {Record<string, string>}
         */
        this.customFonts = {};

        /**
         * <style> element used for custom fonts.
         * @type {HTMLStyleElement|null}
         */
        this._customFontStyles = null;

        /**
         * Export internals for third-party extensions.
         */
        this.exports = {
            twgl,
            SVGRenderer,
            Drawable,
            Skin,
            BitmapSkin,
            TextBubbleSkin,
            PenSkin,
            ParticleSkin,
            TileSkin,
            SVGSkin,
            CanvasMeasurementProvider,
            Rectangle,
            EffectTransform,
            ShaderManager
        };

        // Renderer capability marker used by Unsandboxed extensions that require custom renderer APIs.
        this._unsandboxedRendererInfo = {
            vendor: 'unsandboxed',
            particleApiVersion: 1,
            supportsParticleLayers: true,
            supportsParticleLayerBlend: true,
            tileApiVersion: 1,
            supportsTileSkin: true
        };
    }

    /**
     * Report Unsandboxed renderer capabilities for extension feature-gating.
     * @returns {{vendor: string, particleApiVersion: number, supportsParticleLayers: boolean, supportsParticleLayerBlend: boolean, tileApiVersion: number, supportsTileSkin: boolean}}
     */
    getUnsandboxedRendererInfo () {
        return this._unsandboxedRendererInfo;
    }

    // tw: implement high quality pen option
    setUseHighQualityRender (enabled) {
        this.dirty = true;
        this.useHighQualityRender = enabled;
        this.emit(RenderConstants.Events.UseHighQualityRenderChanged, enabled);
        this._updateRenderQuality();
    }
    _updateRenderQuality () {
        if (this._penSkinId !== null) {
            const skin = this._allSkins[this._penSkinId];
            if (skin) {
                if (this.useHighQualityRender) {
                    skin.setRenderQuality(this.canvas.width / this._nativeSize[0]);
                } else {
                    skin.setRenderQuality(1);
                }
            }
        }
        for (const drawable of this._allDrawables) {
            if (drawable) {
                drawable.setHighQuality(this.useHighQualityRender);
            }
        }
    }

    /**
     * Configure whether the renderer should let projects access private skins.
     * @param {boolean} allowPrivateSkinAccess Whether projects can access private skins or not.
     */
    setPrivateSkinAccess (allowPrivateSkinAccess) {
        this.allowPrivateSkinAccess = allowPrivateSkinAccess;
        this.emit(RenderConstants.Events.AllowPrivateSkinAccessChanged, allowPrivateSkinAccess);
    }

    /**
     * Modify the suggested maximum texture dimension. This should be set before any skins are created.
     * @param {number} newMax The new maximum in texels
     */
    setMaxTextureDimension (newMax) {
        const hardwareLimit = this._gl.getParameter(this._gl.MAX_TEXTURE_SIZE);
        this.maxTextureDimension = Math.min(newMax, hardwareLimit);
    }

    /**
     * @returns {WebGLRenderingContext} the WebGL rendering context associated with this renderer.
     */
    get gl () {
        return this._gl;
    }

    /**
     * @returns {HTMLCanvasElement} the canvas of the WebGL rendering context associated with this renderer.
     */
    get canvas () {
        return this._gl && this._gl.canvas;
    }

    /**
     * Set the physical size of the stage in device-independent pixels.
     * This will be multiplied by the device's pixel ratio on high-DPI displays.
     * @param {int} pixelsWide The desired width in device-independent pixels.
     * @param {int} pixelsTall The desired height in device-independent pixels.
     */
    resize (pixelsWide, pixelsTall) {
        const {canvas} = this._gl;
        const pixelRatio = window.devicePixelRatio || 1;
        const newWidth = Math.round(pixelsWide * pixelRatio);
        const newHeight = Math.round(pixelsTall * pixelRatio);

        // Certain operations, such as moving the color picker, call `resize` once per frame, even though the canvas
        // size doesn't change. To avoid unnecessary canvas updates, check that we *really* need to resize the canvas.
        if (canvas.width !== newWidth || canvas.height !== newHeight) {
            canvas.width = newWidth;
            canvas.height = newHeight;

            this._updateRenderQuality();
            this._updateOverlays();

            // Resizing the canvas causes it to be cleared, so redraw it.
            this.dirty = true;
            this.draw();
        }

    }

    /**
     * Set the background color for the stage. The stage will be cleared with this
     * color each frame.
     * @param {number} red The red component for the background.
     * @param {number} green The green component for the background.
     * @param {number} blue The blue component for the background.
     * @param {number} alpha The alpha component for the background.
     */
    setBackgroundColor (red, green, blue, alpha = 1) {
        this.dirty = true;

        // WebGL will want the color to be pre-multiplied.

        this._backgroundColor4f[0] = red * alpha;
        this._backgroundColor4f[1] = green * alpha;
        this._backgroundColor4f[2] = blue * alpha;
        this._backgroundColor4f[3] = alpha;

        this._backgroundColor3b[0] = red * alpha * 255;
        this._backgroundColor3b[1] = green * alpha * 255;
        this._backgroundColor3b[2] = blue * alpha * 255;

    }

    /**
     * Tell the renderer to draw various debug information to the provided canvas
     * during certain operations.
     * @param {canvas} canvas The canvas to use for debug output.
     */
    setDebugCanvas (canvas) {
        this._debugCanvas = canvas;
    }

    /**
     * Control the use of the GPU or CPU paths in `isTouchingColor`.
     * @param {RenderWebGL.UseGpuModes} useGpuMode - automatically decide, force CPU, or force GPU.
     */
    setUseGpuMode (useGpuMode) {
        this._useGpuMode = useGpuMode;
    }

    /**
     * Set logical size of the stage in Scratch units.
     * @param {int} xLeft The left edge's x-coordinate. Scratch 2 uses -240.
     * @param {int} xRight The right edge's x-coordinate. Scratch 2 uses 240.
     * @param {int} yBottom The bottom edge's y-coordinate. Scratch 2 uses -180.
     * @param {int} yTop The top edge's y-coordinate. Scratch 2 uses 180.
     */
    setStageSize (xLeft, xRight, yBottom, yTop) {
        this._xLeft = xLeft;
        this._xRight = xRight;
        this._yBottom = yBottom;
        this._yTop = yTop;

        this.cameraState.width = xRight;
        this.cameraState.height = yTop;

        this._setNativeSize(Math.abs(xRight - xLeft), Math.abs(yBottom - yTop));

        this._updateProjection();
    }

    /**
     * Update any/all camera values.
     * @param {int} x The camera's x-coordinate.
     * @param {int} y The camera's y-coordinate.
     * @param {int} dir The camera's rotation.
     * @param {int} zoom The camera's zoom.
     */
    _updateCamera (x, y, dir, zoom) {
        this.cameraState.x = x;
        this.cameraState.y = y;

        zoom = zoom / 100;
        dir = -dir + 90;
        dir = (dir / 180) * Math.PI;
        this.cameraState.sin = Math.sin(dir) * zoom;
        this.cameraState.cos = Math.cos(dir) * zoom;
        this.cameraState.zoom = zoom;
        this.cameraState.dir = dir;

        this._updateProjection();
        this._syncPenDrawablesToCamera();
    }

    _syncPenDrawablesToCamera () {
        if (!this._cameraLockedPen || this._penSkinId === null) return;

        const penSkin = this._allSkins[this._penSkinId];
        if (!penSkin) return;

        const x = this.cameraState.x || 0;
        const y = this.cameraState.y || 0;
        if (this._penDrawablesCameraX === x && this._penDrawablesCameraY === y) return;

        for (let i = 0; i < this._allDrawables.length; i++) {
            const drawable = this._allDrawables[i];
            if (!drawable || drawable.skin !== penSkin) continue;
            this.updateDrawablePositionExact(i, [x, y]);
        }

        this._penDrawablesCameraX = x;
        this._penDrawablesCameraY = y;
    }

    _cameraLockPenPoint (x, y) {
        if (!this._cameraLockedPen) return [x, y];
        return [x - this.cameraState.x, y - this.cameraState.y];
    }

    _getPenLastCamera (penSkinID) {
        const last = this._penLastCameraBySkin[penSkinID];
        if (last && Number.isFinite(last.x) && Number.isFinite(last.y)) {
            return last;
        }
        return {
            x: this.cameraState.x,
            y: this.cameraState.y
        };
    }

    _setPenLastCamera (penSkinID, x, y) {
        this._penLastCameraBySkin[penSkinID] = {x, y};
    }

    _cameraLockPenPoints (points, count) {
        if (!this._cameraLockedPen || !points) return points;

        const maxFromArray = Math.floor(points.length / 2);
        const pointsToTransform = typeof count === 'number' ? Math.min(count, maxFromArray) : maxFromArray;
        if (pointsToTransform <= 0) return points;

        const requiredLength = pointsToTransform * 2;
        if (!this._cameraLockedPenPoints || this._cameraLockedPenPoints.length < requiredLength) {
            this._cameraLockedPenPoints = new Float32Array(requiredLength);
        }

        const output = this._cameraLockedPenPoints;
        const cx = this.cameraState.x;
        const cy = this.cameraState.y;
        for (let i = 0; i < requiredLength; i += 2) {
            output[i] = points[i] - cx;
            output[i + 1] = points[i + 1] - cy;
        }

        return output;
    }

    _updateProjection() {
        const sin = this.cameraState.sin;
        const cos = this.cameraState.cos;
        const width = this.cameraState.width;
        // swap yBottom & yTop to fit Scratch convention of +y=up
        const height = this.cameraState.height;
        const x = this.cameraState.x;
        const y = this.cameraState.y;

        this._projection = [
            cos / width,
            -sin / height,
            0,
            0,
            sin / width,
            cos / height,
            0,
            0,
            0,
            0,
            -1,
            0,
            (cos * -x + sin * -y) / width,
            (cos * -y - sin * -x) / height,
            0,
            1,
        ];
        this.dirty = true;
    }

    _translateX(x, fromTopLeft = false, multiplier = 1, doZoom = true) {
        const cx = this.cameraState.x;
        const zoom = this.cameraState.zoom;

        const w = fromTopLeft ? this.cameraState.width : 0;
        return (x - w) / (doZoom ? zoom : 1) + w + cx * multiplier;
    }

    _translateY(y, fromTopLeft = false, multiplier = 1, doZoom = true) {
        const cy = this.cameraState.y;
        const zoom = this.cameraState.zoom;

        const h = fromTopLeft ? this.cameraState.height : 0;
        return (y - h) / (doZoom ? zoom : 1) + h + cy * multiplier;
    }

    rotate(cx, cy, x, y, radians) {
        const cos = Math.cos(radians),
            sin = Math.sin(radians),
            nx = cos * (x - cx) + sin * (y - cy) + cx,
            ny = cos * (y - cy) - sin * (x - cx) + cy;
        return [nx, ny];
    }

    /**
     * Get client-space dimensions consistent with pointer event coordinates.
     * @returns {Array<number>} [width, height]
     */
    _getClientSpaceSize () {
        const canvas = this._gl.canvas;
        const rect = canvas.getBoundingClientRect();
        const width = rect.width || canvas.clientWidth || this._nativeSize[0];
        const height = rect.height || canvas.clientHeight || this._nativeSize[1];
        return [width, height];
    }

    /**
     * Convert a client-space point to Scratch world-space.
     * @param {number} x Client-space x coordinate.
     * @param {number} y Client-space y coordinate.
     * @returns {Array<number>} Scratch-space [x, y].
     */
    clientSpaceToScratchPoint (x, y) {
        const [clientWidth, clientHeight] = this._getClientSpaceSize();

        // Screen-space coordinates in Scratch units before camera transform.
        const u = this._xLeft + ((x / clientWidth) * this._nativeSize[0]);
        const v = this._yTop - ((y / clientHeight) * this._nativeSize[1]);

        // Invert the camera transform exactly:
        // [u v]^T = A * ([X Y]^T - [camX camY]^T), where A = zoom * R.
        const c = this.cameraState.cos;
        const s = this.cameraState.sin;
        const det = (c * c) + (s * s) || 1;

        const dx = ((c * u) - (s * v)) / det;
        const dy = ((s * u) + (c * v)) / det;

        return [
            this.cameraState.x + dx,
            this.cameraState.y + dy
        ];
    }

    /**
     * Convert a client-space movement delta to world-space movement delta.
     * @param {number} dx Client-space delta x.
     * @param {number} dy Client-space delta y.
     * @returns {Array<number>} World-space delta [dx, dy].
     */
    clientDeltaToScratchDelta (dx, dy) {
        const [clientWidth, clientHeight] = this._getClientSpaceSize();

        // Screen-space delta in Scratch units before camera transform.
        const u = dx * (this._nativeSize[0] / clientWidth);
        const v = -dy * (this._nativeSize[1] / clientHeight);

        // Invert linear camera transform A = zoom * R.
        const c = this.cameraState.cos;
        const s = this.cameraState.sin;
        const det = (c * c) + (s * s) || 1;

        return [
            ((c * u) - (s * v)) / det,
            ((s * u) + (c * v)) / det
        ];
    }

    translateX(x, fromTopLeft = false, xMult = 1, doZoom = true, y = 0, yMult = xMult) {
        const cx = this.cameraState.x;
        const cy = this.cameraState.y;
        const dir = this.cameraState.dir;

        if (dir % 360 === 0 || !doZoom) {
            return this._translateX(x, fromTopLeft, xMult, doZoom);
        } else {
            const w = fromTopLeft ? this.cameraState.width : 0;
            const h = fromTopLeft ? this.cameraState.height : 0;
            const rotated = this.rotate(
                cx + w, 
                cy + h, 
                this._translateX(x, fromTopLeft, xMult, doZoom),
                this._translateY(y, fromTopLeft, yMult, doZoom),
                dir
            );
            return rotated[0];
        }
    }

    translateY(y, fromTopLeft = false, yMult = 1, doZoom = true, x = 0, xMult = yMult) {
        const cx = this.cameraState.x;
        const cy = this.cameraState.y;
        const dir = this.cameraState.dir;

        if (dir % 360 === 0 || !doZoom) {
            return this._translateY(y, fromTopLeft, yMult, doZoom);
        } else {
            const w = fromTopLeft ? this.cameraState.width : 0;
            const h = fromTopLeft ? this.cameraState.height : 0;
            const rotated = this.rotate(
                cx + w, 
                cy + h, 
                this._translateX(x, fromTopLeft, xMult, doZoom),
                this._translateY(y, fromTopLeft, yMult, doZoom),
                dir
            );
            return rotated[1];
        }
    }

    /**
     * Convert a Scratch world-space point to neutral stage UV coordinates.
     * Neutral means camera transform is intentionally ignored.
     * @param {number} x world-space x.
     * @param {number} y world-space y.
     * @returns {{x: number, y: number}} UV coordinates where (0.5, 0.5) is stage center.
     */
    scratchPointToNeutralStageUV (x, y) {
        const width = (Array.isArray(this._nativeSize) && Number(this._nativeSize[0]) > 0) ? Number(this._nativeSize[0]) : 480;
        const height = (Array.isArray(this._nativeSize) && Number(this._nativeSize[1]) > 0) ? Number(this._nativeSize[1]) : 360;
        const px = Number(x) || 0;
        const py = Number(y) || 0;

        return {
            x: 0.5 + (px / width),
            y: 0.5 - (py / height)
        };
    }

    /**
     * @return {Array<int>} the "native" size of the stage, which is used for pen, query renders, etc.
     */
    getNativeSize () {
        return [this._nativeSize[0], this._nativeSize[1]];
    }

    /**
     * Set the "native" size of the stage, which is used for pen, query renders, etc.
     * @param {int} width - the new width to set.
     * @param {int} height - the new height to set.
     * @private
     * @fires RenderWebGL#event:NativeSizeChanged
     */
    _setNativeSize (width, height) {
        this._nativeSize = [width, height];
        this._updateOverlays();
        this.emit(RenderConstants.Events.NativeSizeChanged, {newSize: this._nativeSize});
    }

    /**
     * @param {HTMLElement} element HTML element
     * @param {string} mode Resize mode
     * @returns {*} Internal overlay object
     */
    addOverlay (element, mode = 'scale') {
        const container = document.createElement('div');
        container.appendChild(element);
        this.overlayContainer.appendChild(container);
        const overlay = {
            container,
            userElement: element,
            mode
        };
        this._overlays.push(overlay);
        this._updateOverlays();
        return overlay;
    }

    /**
     * @param {HTMLElement} element HTML element
     */
    removeOverlay (element) {
        const overlayIndex = this._overlays.findIndex(i => i.userElement === element);
        if (overlayIndex !== -1) {
            this._overlays[overlayIndex].container.remove();
            this._overlays.splice(overlayIndex, 1);
        }
    }

    _updateOverlays () {
        const [nativeWidth, nativeHeight] = this._nativeSize;
        const dpiIndependentWidth = this.canvas.width / window.devicePixelRatio;
        const dpiIndependentHeight = this.canvas.height / window.devicePixelRatio;

        this.overlayContainer.style.width = `${dpiIndependentWidth}px`;
        this.overlayContainer.style.height = `${dpiIndependentHeight}px`;

        for (const overlay of this._overlays) {
            const container = overlay.container;
            if (overlay.mode === 'scale' || overlay.mode === 'scale-centered') {
                const xScale = dpiIndependentWidth / nativeWidth;
                const yScale = dpiIndependentHeight / nativeHeight;
                container.style.width = `${nativeWidth}px`;
                container.style.height = `${nativeHeight}px`;

                const scale = `scale(${xScale}, ${yScale})`;
                container.style.transformOrigin = 'top left';
                if (overlay.mode === 'scale') {
                    container.style.transform = scale;
                } else {
                    const shiftToCenter = `translate(${nativeWidth / 2}px, ${nativeHeight / 2}px)`;
                    container.style.transform = `${scale} ${shiftToCenter}`;
                }
            } else {
                container.style.transform = '';
                container.style.width = '100%';
                container.style.height = '100%';
            }
        }
    }

    /**
     * Create a new bitmap skin from a snapshot of the provided bitmap data.
     * @param {ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} bitmapData - new contents for this skin.
     * @param {!int} [costumeResolution=1] - The resolution to use for this bitmap.
     * @param {?Array<number>} [rotationCenter] Optional: rotation center of the skin. If not supplied, the center of
     * the skin will be used.
     * @returns {!int} the ID for the new skin.
     */
    createBitmapSkin (bitmapData, costumeResolution, rotationCenter) {
        const skinId = this._nextSkinId++;
        const newSkin = new BitmapSkin(skinId, this);
        newSkin.setBitmap(bitmapData, costumeResolution, rotationCenter);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Create a new GPU viewport skin.
     * @param {number} width texture width.
     * @param {number} height texture height.
     * @returns {!int} skin ID.
     */
    createViewportSkin (width, height) {
        const skinId = this._nextSkinId++;
        const newSkin = new ViewportSkin(skinId, this);
        newSkin.setViewportSize(width, height);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Create a new SVG skin.
     * @param {!string} svgData - new SVG to use.
     * @param {?Array<number>} rotationCenter Optional: rotation center of the skin. If not supplied, the center of the
     * skin will be used
     * @returns {!int} the ID for the new skin.
     */
    createSVGSkin (svgData, rotationCenter) {
        const skinId = this._nextSkinId++;
        const newSkin = new SVGSkin(skinId, this);
        newSkin.setSVG(svgData, rotationCenter);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Create a new PenSkin - a skin which implements a Scratch pen layer.
     * @returns {!int} the ID for the new skin.
     */
    createPenSkin () {
        const skinId = this._nextSkinId++;
        const newSkin = new PenSkin(skinId, this);
        this._allSkins[skinId] = newSkin;
        // tw: track id of pen skin
        this._penSkinId = skinId;
        this._penDrawablesCameraX = null;
        this._penDrawablesCameraY = null;
        // tw: high quality pen may have been enabled before the pen skin was created
        this._updateRenderQuality();
        return skinId;
    }

    /**
     * Create a new ParticleSkin - a skin specialized for particle rendering.
     * @returns {!int} the ID for the new skin.
     */
    createParticleSkin () {
        const skinId = this._nextSkinId++;
        const newSkin = new ParticleSkin(skinId, this);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Create a new TileSkin.
     * @param {object=} tileData Initial tilemap payload.
     * @returns {!int} the ID for the new skin.
     */
    createTileSkin (tileData) {
        const skinId = this._nextSkinId++;
        const newSkin = new TileSkin(skinId, this);
        this._allSkins[skinId] = newSkin;
        if (tileData) {
            newSkin.setTilemapData(tileData);
        } else {
            newSkin.setTilemapData({});
        }
        return skinId;
    }

    /**
     * Create a particle render layer (skin + drawable) owned by the renderer.
     * @param {string} [group='sprite'] layer group to place the drawable into.
     * @returns {{skinId: number, drawableId: number}} handle to the created layer.
     */
    createParticleLayer (group = 'sprite') {
        const skinId = this.createParticleSkin();
        const drawableId = this.createDrawable(group);
        this.markDrawableAsNoninteractive(drawableId);
        this.updateDrawableSkinId(drawableId, skinId);
        return {skinId, drawableId};
    }

    /**
     * Create a set of particle render layers (skin + drawable per layer).
     * @param {number} layerCount number of layers to create.
     * @param {string} [group='sprite'] layer group to place the drawables into.
     * @returns {{group: string, layers: Array<{skinId: number, drawableId: number}>}} handle for the layer set.
     */
    createParticleLayerSet (layerCount, group = 'sprite') {
        const count = Math.max(1, Math.round(layerCount || 1));
        const layers = [];
        for (let i = 0; i < count; i++) {
            layers.push(this.createParticleLayer(group));
        }
        return {group, layers};
    }

    /**
     * Destroy a particle render layer previously created by createParticleLayer.
     * @param {{skinId: number, drawableId: number}} layerHandle handle returned by createParticleLayer.
     * @param {string} [group='sprite'] layer group that the drawable belongs to.
     */
    destroyParticleLayer (layerHandle, group = 'sprite') {
        if (!layerHandle || typeof layerHandle !== 'object') return;
        const {skinId, drawableId} = layerHandle;
        if (typeof drawableId === 'number') {
            this.destroyDrawable(drawableId, group);
        }
        if (typeof skinId === 'number') {
            this.destroySkin(skinId);
        }
    }

    /**
     * Destroy a particle layer set previously created by createParticleLayerSet.
     * @param {{group: string, layers: Array<{skinId: number, drawableId: number}>}} layerSetHandle handle returned by createParticleLayerSet.
     * @param {string} [group='sprite'] fallback group for drawables.
     */
    destroyParticleLayerSet (layerSetHandle, group = 'sprite') {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        const targetGroup = layerSetHandle.group || group;
        for (const layer of layerSetHandle.layers) {
            this.destroyParticleLayer(layer, targetGroup);
        }
    }

    /**
     * Set blending for a particle layer drawable.
     * @param {number} drawableId drawable id for particle layer.
     * @param {string} mode blend mode.
     * @param {number} [amount=100] blend amount percentage.
     */
    setParticleLayerBlend (drawableId, mode, amount = 100) {
        this.updateDrawableBlendMode(drawableId, mode || 'default');
        this.updateDrawableBlendAmount(drawableId, amount);
    }

    /**
     * Set blend mode for a specific layer in a particle layer set.
     * @param {{layers: Array<{drawableId: number}>}} layerSetHandle layer set handle.
     * @param {number} layerIndex index of the layer to configure.
     * @param {string} mode blend mode.
     * @param {number} [amount=100] blend amount percentage.
     */
    setParticleLayerSetBlend (layerSetHandle, layerIndex, mode, amount = 100) {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        const layer = layerSetHandle.layers[layerIndex];
        if (!layer || typeof layer.drawableId !== 'number') return;
        this.setParticleLayerBlend(layer.drawableId, mode, amount);
    }

    /**
     * Clear all skins in a particle layer set.
     * @param {{layers: Array<{skinId: number}>}} layerSetHandle layer set handle.
     */
    clearParticleLayerSet (layerSetHandle) {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        for (const layer of layerSetHandle.layers) {
            if (layer && typeof layer.skinId === 'number') {
                this.particleClear(layer.skinId);
            }
        }
    }

    /**
     * Draw particle points into a specific layer of a particle layer set.
     * @param {{layers: Array<{skinId: number}>}} layerSetHandle layer set handle.
     * @param {number} layerIndex index of the destination layer.
     * @param {{diameter?: number, color4f?: Array<number>}} particleAttributes point draw attributes.
     * @param {Float32Array|Array<number>} points interleaved x/y pairs.
     * @param {number=} count optional number of points to draw.
     */
    particleLayerSetPoints (layerSetHandle, layerIndex, particleAttributes, points, count) {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        const layer = layerSetHandle.layers[layerIndex];
        if (!layer || typeof layer.skinId !== 'number') return;
        this.particlePoints(layer.skinId, particleAttributes, points, count);
    }

    /**
     * Draw velocity-oriented particle streaks into a specific layer of a particle layer set.
     * @param {{layers: Array<{skinId: number}>}} layerSetHandle layer set handle.
     * @param {number} layerIndex index of the destination layer.
     * @param {{diameter?: number, color4f?: Array<number>}} particleAttributes streak draw attributes.
     * @param {Float32Array|Array<number>} points interleaved x/y pairs.
     * @param {Float32Array|Array<number>} velocities interleaved vx/vy pairs.
     * @param {number=} count optional number of points to draw.
     * @param {number=} stretch scalar applied to velocity for streak length.
     */
    particleLayerSetVelocityPoints (layerSetHandle, layerIndex, particleAttributes, points, velocities, count, stretch) {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        const layer = layerSetHandle.layers[layerIndex];
        if (!layer || typeof layer.skinId !== 'number') return;
        this.particleVelocityPoints(layer.skinId, particleAttributes, points, velocities, count, stretch);
    }

    /**
     * Draw flame-styled particles into a specific layer of a particle layer set.
     * @param {{layers: Array<{skinId: number}>}} layerSetHandle layer set handle.
     * @param {number} layerIndex index of the destination layer.
     * @param {{diameter?: number, color4f?: Array<number>}} particleAttributes draw attributes.
     * @param {Float32Array|Array<number>} points interleaved x/y pairs.
     * @param {Float32Array|Array<number>} velocities interleaved vx/vy pairs.
     * @param {Float32Array|Array<number>} seeds per-particle seed values.
     * @param {number=} count optional number of particles to draw.
     * @param {object=} options flame rendering options.
     */
    particleLayerSetFlamePoints (layerSetHandle, layerIndex, particleAttributes, points, velocities, seeds, count, options) {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        const layer = layerSetHandle.layers[layerIndex];
        if (!layer || typeof layer.skinId !== 'number') return;
        this.particleFlamePoints(layer.skinId, particleAttributes, points, velocities, seeds, count, options);
    }

    /**
     * Reorder all drawables in a particle layer set while keeping layer order contiguous.
     * @param {{group?: string, layers: Array<{drawableId: number}>}} layerSetHandle layer set handle.
     * @param {number} order target order for the first layer drawable.
     * @param {string} [group='sprite'] fallback draw-list group.
     */
    setParticleLayerSetOrder (layerSetHandle, order, group = 'sprite') {
        if (!layerSetHandle || !Array.isArray(layerSetHandle.layers)) return;
        const targetGroup = layerSetHandle.group || group;
        for (let i = 0; i < layerSetHandle.layers.length; i++) {
            const layer = layerSetHandle.layers[i];
            if (!layer || typeof layer.drawableId !== 'number') continue;
            const targetOrder = Number.isFinite(order) ? (order + i) : order;
            this.setDrawableOrder(layer.drawableId, targetOrder, targetGroup);
        }
    }

    /**
     * Create a new SVG skin using the text bubble svg creator. The rotation center
     * is always placed at the top left.
     * @param {!string} type - either "say" or "think".
     * @param {!string} text - the text for the bubble.
     * @param {!boolean} pointsLeft - which side the bubble is pointing.
     * @returns {!int} the ID for the new skin.
     */
    createTextSkin (type, text, pointsLeft) {
        const skinId = this._nextSkinId++;
        const newSkin = new TextBubbleSkin(skinId, this);
        newSkin.setTextBubble(type, text, pointsLeft);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Update an existing SVG skin, or create an SVG skin if the previous skin was not SVG.
     * @param {!int} skinId the ID for the skin to change.
     * @param {!string} svgData - new SVG to use.
     * @param {?Array<number>} rotationCenter Optional: rotation center of the skin. If not supplied, the center of the
     * skin will be used
     */
    updateSVGSkin (skinId, svgData, rotationCenter) {
        if (this._allSkins[skinId] instanceof SVGSkin) {
            this._allSkins[skinId].setSVG(svgData, rotationCenter);
            return;
        }

        const newSkin = new SVGSkin(skinId, this);
        newSkin.setSVG(svgData, rotationCenter);
        this._reskin(skinId, newSkin);
    }

    /**
     * Update an existing bitmap skin, or create a bitmap skin if the previous skin was not bitmap.
     * @param {!int} skinId the ID for the skin to change.
     * @param {!ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} imgData - new contents for this skin.
     * @param {!number} bitmapResolution - the resolution scale for a bitmap costume.
     * @param {?Array<number>} rotationCenter Optional: rotation center of the skin. If not supplied, the center of the
     * skin will be used
     */
    updateBitmapSkin (skinId, imgData, bitmapResolution, rotationCenter) {
        if (this._allSkins[skinId] instanceof BitmapSkin) {
            this._allSkins[skinId].setBitmap(imgData, bitmapResolution, rotationCenter);
            return;
        }

        const newSkin = new BitmapSkin(skinId, this);
        newSkin.setBitmap(imgData, bitmapResolution, rotationCenter);
        this._reskin(skinId, newSkin);
    }

    /**
     * Update an existing TileSkin, or create one if the previous skin was not TileSkin.
     * @param {!int} skinId The ID for the skin to change.
     * @param {!object} tileData Tilemap payload.
     */
    updateTileSkin (skinId, tileData) {
        if (this._allSkins[skinId] instanceof TileSkin) {
            this._allSkins[skinId].setTilemapData(tileData || {});
            return;
        }

        const newSkin = new TileSkin(skinId, this);
        newSkin.setTilemapData(tileData || {});
        this._reskin(skinId, newSkin);
    }

    /**
     * Set one cell in a TileSkin layer.
     * @param {!int} skinId TileSkin ID.
     * @param {string|number} layerName Layer identifier.
     * @param {number} x Cell x coordinate.
     * @param {number} y Cell y coordinate.
     * @param {string|number|null} tileId Tile identifier; clears when empty.
     */
    updateTileSkinCell (skinId, layerName, x, y, tileId) {
        const skin = this._allSkins[skinId];
        if (!(skin instanceof TileSkin)) {
            return;
        }
        skin.setCell(layerName, x, y, tileId);
    }

    /**
     * Replace one TileSkin layer from cell data.
     * @param {!int} skinId TileSkin ID.
     * @param {string|number} layerName Layer identifier.
     * @param {*} cells Layer cell data.
     */
    updateTileSkinLayer (skinId, layerName, cells) {
        const skin = this._allSkins[skinId];
        if (!(skin instanceof TileSkin)) {
            return;
        }
        skin.setLayer(layerName, cells);
    }

    /**
     * Replace TileSkin tileset.
     * @param {!int} skinId TileSkin ID.
     * @param {*} tileset Mapping/array of tile sources.
     */
    updateTileSkinTileset (skinId, tileset) {
        const skin = this._allSkins[skinId];
        if (!(skin instanceof TileSkin)) {
            return;
        }
        skin.setTileset(tileset);
    }

    /**
     * Clear all layers in a TileSkin.
     * @param {!int} skinId TileSkin ID.
     */
    clearTileSkin (skinId) {
        const skin = this._allSkins[skinId];
        if (!(skin instanceof TileSkin)) {
            return;
        }
        skin.clearLayers();
    }

    _reskin (skinId, newSkin) {
        const oldSkin = this._allSkins[skinId];
        this._allSkins[skinId] = newSkin;

        // Tell drawables to update
        for (const drawable of this._allDrawables) {
            if (drawable && drawable.skin === oldSkin) {
                drawable.skin = newSkin;
            }
        }
        oldSkin.dispose();
    }

    /**
     * Update a skin using the text bubble svg creator.
     * @param {!int} skinId the ID for the skin to change.
     * @param {!string} type - either "say" or "think".
     * @param {!string} text - the text for the bubble.
     * @param {!boolean} pointsLeft - which side the bubble is pointing.
     */
    updateTextSkin (skinId, type, text, pointsLeft) {
        if (this._allSkins[skinId] instanceof TextBubbleSkin) {
            this._allSkins[skinId].setTextBubble(type, text, pointsLeft);
            return;
        }

        const newSkin = new TextBubbleSkin(skinId, this);
        newSkin.setTextBubble(type, text, pointsLeft);
        this._reskin(skinId, newSkin);
    }

    /**
     * Destroy an existing skin. Do not use the skin or its ID after calling this.
     * @param {!int} skinId - The ID of the skin to destroy.
     */
    destroySkin (skinId) {
        const oldSkin = this._allSkins[skinId];
        oldSkin.dispose();
        delete this._allSkins[skinId];
    }

    /**
     * Create a new Drawable and add it to the scene.
     * @param {string} group Layer group to add the drawable to
     * @returns {int} The ID of the new Drawable.
     */
    createDrawable (group) {
        if (!group || !Object.prototype.hasOwnProperty.call(this._layerGroups, group)) {
            log.warn('Cannot create a drawable without a known layer group');
            return;
        }
        const drawableID = this._nextDrawableId++;
        const drawable = new Drawable(drawableID, this);
        this._allDrawables[drawableID] = drawable;
        this._addToDrawList(drawableID, group);
        // tw: implement high quality render
        drawable.setHighQuality(this.useHighQualityRender);

        drawable.skin = null;

        return drawableID;
    }

    /**
     * @param {CanvasMeasurementProvider} measurementProvider helper for measuring text
     * @returns {TextWrapper} an instance of TextWrapper
     */
    createTextWrapper (measurementProvider) {
        return new (lazilyLoadTextWrapper())(measurementProvider);
    }

    /**
     * Mark a skin as containing private information.
     * @param {number} skinID The skin's ID
     */
    markSkinAsPrivate (skinID) {
        const skin = this._allSkins[skinID];
        if (!skin) {
            return;
        }
        skin.private = true;
    }

    /**
     * Mark a drawable as being non-interactive by default.
     * @param {number} drawableID The drawable's ID
     */
    markDrawableAsNoninteractive (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            return;
        }
        drawable.interactive = false;
    }

    /**
     * Set the layer group ordering for the renderer.
     * @param {Array<string>} groupOrdering The ordered array of layer group
     * names
     */
    setLayerGroupOrdering (groupOrdering) {
        this._groupOrdering = groupOrdering;
        for (let i = 0; i < this._groupOrdering.length; i++) {
            this._layerGroups[this._groupOrdering[i]] = {
                groupIndex: i,
                drawListOffset: 0
            };
        }
    }

    _addToDrawList (drawableID, group) {
        const currentLayerGroup = this._layerGroups[group];
        const currentGroupOrderingIndex = currentLayerGroup.groupIndex;

        const drawListOffset = this._endIndexForKnownLayerGroup(currentLayerGroup);
        this._drawList.splice(drawListOffset, 0, drawableID);

        this._updateOffsets('add', currentGroupOrderingIndex);
    }

    _updateOffsets (updateType, currentGroupOrderingIndex) {
        for (let i = currentGroupOrderingIndex + 1; i < this._groupOrdering.length; i++) {
            const laterGroupName = this._groupOrdering[i];
            if (updateType === 'add') {
                this._layerGroups[laterGroupName].drawListOffset++;
            } else if (updateType === 'delete'){
                this._layerGroups[laterGroupName].drawListOffset--;
            }
        }
    }

    get _visibleDrawList () {
        return this._drawList.filter(id => {
            const drawable = this._allDrawables[id];
            return !!(drawable && drawable._visible);
        });
    }

    // Given a layer group, return the index where it ends (non-inclusive),
    // e.g. the returned index does not have a drawable from this layer group in it)
    _endIndexForKnownLayerGroup (layerGroup) {
        const groupIndex = layerGroup.groupIndex;
        if (groupIndex === this._groupOrdering.length - 1) {
            return this._drawList.length;
        }
        return this._layerGroups[this._groupOrdering[groupIndex + 1]].drawListOffset;
    }

    /**
     * Destroy a Drawable, removing it from the scene.
     * @param {int} drawableID The ID of the Drawable to remove.
     * @param {string} group Group name that the drawable belongs to
     */
    destroyDrawable (drawableID, group) {
        if (!group || !Object.prototype.hasOwnProperty.call(this._layerGroups, group)) {
            log.warn('Cannot destroy drawable without known layer group.');
            return;
        }
        this.dirty = true;
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            return;
        }
        drawable.dispose();
        delete this._allDrawables[drawableID];

        const currentLayerGroup = this._layerGroups[group];
        const endIndex = this._endIndexForKnownLayerGroup(currentLayerGroup);

        let index = currentLayerGroup.drawListOffset;
        while (index < endIndex) {
            if (this._drawList[index] === drawableID) {
                break;
            }
            index++;
        }
        if (index < endIndex) {
            this._drawList.splice(index, 1);
            this._updateOffsets('delete', currentLayerGroup.groupIndex);
            return;
        }

        // Certain custom extensions, such as SharkPool Layer Control, thoroughly corrupt internal state
        // by rearranging drawables outside the layer they ought to belong to. This breaks a lot of things
        // in various ways. One of the things it breaks is the loop above where we try to find the drawable
        // by checking where its layer starts and ends. The impact of this corruption is severe enough that
        // it's best if we work around it.
        index = this._drawList.indexOf(drawableID);
        if (index === -1) {
            log.warn('Could not destroy drawable that could not be found in draw list.');
            return;
        }
        this._drawList.splice(index, 1);
        for (const groupName of this._groupOrdering) {
            if (this._layerGroups[groupName].drawListOffset > index) {
                this._layerGroups[groupName].drawListOffset--;
            }
        }
    }

    /**
     * Returns the position of the given drawableID in the draw list. This is
     * the absolute position irrespective of layer group.
     * @param {number} drawableID The drawable ID to find.
     * @return {number} The postion of the given drawable ID.
     */
    getDrawableOrder (drawableID) {
        return this._drawList.indexOf(drawableID);
    }

    /**
     * Set a drawable's order in the drawable list (effectively, z/layer).
     * Can be used to move drawables to absolute positions in the list,
     * or relative to their current positions.
     * "go back N layers": setDrawableOrder(id, -N, true, 1); (assuming stage at 0).
     * "go to back": setDrawableOrder(id, 1); (assuming stage at 0).
     * "go to front": setDrawableOrder(id, Infinity);
     * @param {int} drawableID ID of Drawable to reorder.
     * @param {number} order New absolute order or relative order adjusment.
     * @param {string=} group Name of layer group drawable belongs to.
     * Reordering will not take place if drawable cannot be found within the bounds
     * of the layer group.
     * @param {boolean=} optIsRelative If set, `order` refers to a relative change.
     * @param {number=} optMin If set, order constrained to be at least `optMin`.
     * @return {?number} New order if changed, or null.
     */
    setDrawableOrder (drawableID, order, group, optIsRelative, optMin) {
        if (!group || !Object.prototype.hasOwnProperty.call(this._layerGroups, group)) {
            log.warn('Cannot set the order of a drawable without a known layer group.');
            return;
        }

        this.dirty = true;
        const currentLayerGroup = this._layerGroups[group];
        const startIndex = currentLayerGroup.drawListOffset;
        const endIndex = this._endIndexForKnownLayerGroup(currentLayerGroup);

        let oldIndex = startIndex;
        while (oldIndex < endIndex) {
            if (this._drawList[oldIndex] === drawableID) {
                break;
            }
            oldIndex++;
        }

        if (oldIndex < endIndex) {
            // Remove drawable from the list.
            if (order === 0) {
                return oldIndex;
            }

            const _ = this._drawList.splice(oldIndex, 1)[0];
            // Determine new index.
            let newIndex = order;
            if (optIsRelative) {
                newIndex += oldIndex;
            }

            const possibleMin = (optMin || 0) + startIndex;
            const min = (possibleMin >= startIndex && possibleMin < endIndex) ? possibleMin : startIndex;
            newIndex = Math.max(newIndex, min);

            newIndex = Math.min(newIndex, endIndex);

            // Insert at new index.
            this._drawList.splice(newIndex, 0, drawableID);
            return newIndex;
        }

        return null;
    }

    skinWasAltered (skin) {
        // This is very hot function.
        for (let i = 0; i < this._drawList.length; i++) {
            const drawableId = this._drawList[i];
            const drawable = this._allDrawables[drawableId];
            if (!drawable) {
                continue;
            }
            if (drawable._skin === skin || drawable.clipMaskSkin === skin || drawable.viewportSkin === skin) {
                drawable._skinWasAltered();
            }
        }
    }

    /**
     * Draw all current drawables and present the frame on the canvas.
     */
    draw () {
        if (!this.dirty) {
            return;
        }
        this.dirty = false;

        this._doExitDrawRegion();

        const gl = this._gl;

        if (this._hasSceneViewportConsumers()) {
            this._renderSceneViewportTexture();
        }

        twgl.bindFramebufferInfo(gl, null);
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
        // Context expects pre-multiplied colors.
        gl.clearColor(
            this._backgroundColor4f[0],
            this._backgroundColor4f[1],
            this._backgroundColor4f[2],
            this._backgroundColor4f[3]
        );
        gl.clear(gl.COLOR_BUFFER_BIT);

        const snapshotRequested = this._snapshotCallbacks.length > 0;
        this._drawThese(this._drawList, ShaderManager.DRAW_MODE.default, this._projection, {
            framebufferWidth: gl.canvas.width,
            framebufferHeight: gl.canvas.height,
            skipPrivateSkins: snapshotRequested
        });
        if (snapshotRequested) {
            const snapshot = gl.canvas.toDataURL();
            this._snapshotCallbacks.forEach(cb => cb(snapshot));
            this._snapshotCallbacks = [];
            // We need to make sure to always render next frame so that private skins
            // that were skipped this frame will become visible again shortly.
            this.dirty = true;
        }
    }

    /**
     * Build a projection matrix with the same layout as this._projection.
     * @param {number} x camera x.
     * @param {number} y camera y.
     * @param {number} sin camera sine component.
     * @param {number} cos camera cosine component.
     * @param {number} width camera width.
     * @param {number} height camera height.
     * @returns {Array<number>} projection matrix.
     */
    _buildProjectionMatrix (x, y, sin, cos, width, height) {
        return [
            cos / width,
            -sin / height,
            0,
            0,
            sin / width,
            cos / height,
            0,
            0,
            0,
            0,
            -1,
            0,
            ((cos * -x) + (sin * -y)) / width,
            ((cos * -y) - (sin * -x)) / height,
            0,
            1
        ];
    }

    /**
     * Capture the current stage render into a bitmap skin.
     * @param {number} skinId destination bitmap skin id.
     * @param {{excludeDrawableIDs?: Array<number>, neutralCamera?: boolean, skipPrivateSkins?: boolean, redrawAfterCapture?: boolean}} [options]
     * capture options.
     * @returns {boolean} true when capture succeeds.
     */
    captureStageToBitmapSkin (skinId, options = {}) {
        const skin = this._allSkins[skinId];
        if (!skin) return false;

        const gl = this._gl;
        this._doExitDrawRegion();

        twgl.bindFramebufferInfo(gl, null);
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
        gl.clearColor(
            this._backgroundColor4f[0],
            this._backgroundColor4f[1],
            this._backgroundColor4f[2],
            this._backgroundColor4f[3]
        );
        gl.clear(gl.COLOR_BUFFER_BIT);

        const drawProjection = options.neutralCamera ? this._buildProjectionMatrix(
            0,
            0,
            0,
            1,
            Number(this.cameraState.width) || 240,
            Number(this.cameraState.height) || 180
        ) : this._projection;

        const excludedIds = Array.isArray(options.excludeDrawableIDs) ? new Set(options.excludeDrawableIDs) : null;
        const idFilterFunc = excludedIds ? id => !excludedIds.has(id) : null;

        this._drawThese(this._drawList, ShaderManager.DRAW_MODE.default, drawProjection, {
            framebufferWidth: gl.canvas.width,
            framebufferHeight: gl.canvas.height,
            skipPrivateSkins: Boolean(options.skipPrivateSkins),
            idFilterFunc
        });

        this.updateBitmapSkin(skinId, gl.canvas, 1, [gl.canvas.width / 2, gl.canvas.height / 2]);

        const redrawAfterCapture = options.redrawAfterCapture !== false;
        if (redrawAfterCapture) {
            this.dirty = true;
            this.draw();
        } else {
            this.dirty = true;
        }

        return true;
    }

    /**
     * Capture the current stage render into a GPU viewport skin.
     * @param {number} skinId destination viewport skin id.
     * @param {{excludeDrawableIDs?: Array<number>, neutralCamera?: boolean, skipPrivateSkins?: boolean}} [options]
     * capture options.
     * @returns {boolean} true when capture succeeds.
     */
    captureStageToViewportSkin (skinId, options = {}) {
        const skin = this._allSkins[skinId];
        if (!(skin instanceof ViewportSkin)) return false;

        const gl = this._gl;
        skin.setViewportSize(gl.canvas.width, gl.canvas.height);
        const framebufferInfo = skin.framebuffer;
        if (!framebufferInfo) return false;

        this._doExitDrawRegion();
        twgl.bindFramebufferInfo(gl, framebufferInfo);
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
        gl.clearColor(
            this._backgroundColor4f[0],
            this._backgroundColor4f[1],
            this._backgroundColor4f[2],
            this._backgroundColor4f[3]
        );
        gl.clear(gl.COLOR_BUFFER_BIT);

        const drawProjection = options.neutralCamera ? this._buildProjectionMatrix(
            0,
            0,
            0,
            1,
            Number(this.cameraState.width) || 240,
            Number(this.cameraState.height) || 180
        ) : this._projection;

        const excludedIds = Array.isArray(options.excludeDrawableIDs) ? new Set(options.excludeDrawableIDs) : null;
        const idFilterFunc = excludedIds ? id => !excludedIds.has(id) : null;

        this._drawThese(this._drawList, ShaderManager.DRAW_MODE.default, drawProjection, {
            framebufferWidth: gl.canvas.width,
            framebufferHeight: gl.canvas.height,
            skipPrivateSkins: Boolean(options.skipPrivateSkins),
            idFilterFunc
        });

        twgl.bindFramebufferInfo(gl, null);
        this._regionId = null;
        return true;
    }

    /**
     * Get the precise bounds for a Drawable.
     * @param {int} drawableID ID of Drawable to get bounds for.
     * @return {object} Bounds for a tight box around the Drawable.
     */
    getBounds (drawableID) {
        const drawable = this._allDrawables[drawableID];
        // Tell the Drawable about its updated convex hull, if necessary.
        if (drawable.needsConvexHullPoints()) {
            const points = this._getConvexHullPointsForDrawable(drawableID);
            drawable.setConvexHullPoints(points);
        }
        const bounds = drawable.getFastBounds();
        // In debug mode, draw the bounds.
        if (this._debugCanvas) {
            const gl = this._gl;
            this._debugCanvas.width = gl.canvas.width;
            this._debugCanvas.height = gl.canvas.height;
            const context = this._debugCanvas.getContext('2d');
            context.drawImage(gl.canvas, 0, 0);
            context.strokeStyle = '#FF0000';
            const pr = window.devicePixelRatio;
            context.strokeRect(
                pr * (bounds.left + (this._nativeSize[0] / 2)),
                pr * (-bounds.top + (this._nativeSize[1] / 2)),
                pr * (bounds.right - bounds.left),
                pr * (-bounds.bottom + bounds.top)
            );
        }
        return bounds;
    }

    /**
     * Get the precise bounds for a Drawable around the top slice.
     * Used for positioning speech bubbles more closely to the sprite.
     * @param {int} drawableID ID of Drawable to get bubble bounds for.
     * @return {object} Bounds for a tight box around the Drawable top slice.
     */
    getBoundsForBubble (drawableID) {
        const drawable = this._allDrawables[drawableID];
        // Tell the Drawable about its updated convex hull, if necessary.
        if (drawable.needsConvexHullPoints()) {
            const points = this._getConvexHullPointsForDrawable(drawableID);
            drawable.setConvexHullPoints(points);
        }
        const bounds = drawable.getBoundsForBubble();
        // In debug mode, draw the bounds.
        if (this._debugCanvas) {
            const gl = this._gl;
            this._debugCanvas.width = gl.canvas.width;
            this._debugCanvas.height = gl.canvas.height;
            const context = this._debugCanvas.getContext('2d');
            context.drawImage(gl.canvas, 0, 0);
            context.strokeStyle = '#FF0000';
            const pr = window.devicePixelRatio;
            context.strokeRect(
                pr * (bounds.left + (this._nativeSize[0] / 2)),
                pr * (-bounds.top + (this._nativeSize[1] / 2)),
                pr * (bounds.right - bounds.left),
                pr * (-bounds.bottom + bounds.top)
            );
        }
        return bounds;
    }

    /**
     * Get the current skin (costume) size of a Drawable.
     * @param {int} drawableID The ID of the Drawable to measure.
     * @return {Array<number>} Skin size, width and height.
     */
    getCurrentSkinSize (drawableID) {
        const drawable = this._allDrawables[drawableID];
        return this.getSkinSize(drawable.skin.id);
    }

    /**
     * Get the size of a skin by ID.
     * @param {int} skinID The ID of the Skin to measure.
     * @return {Array<number>} Skin size, width and height.
     */
    getSkinSize (skinID) {
        const skin = this._allSkins[skinID];
        return skin.size;
    }

    /**
     * Get the rotation center of a skin by ID.
     * @param {int} skinID The ID of the Skin
     * @return {Array<number>} The rotationCenterX and rotationCenterY
     */
    getSkinRotationCenter (skinID) {
        const skin = this._allSkins[skinID];
        return skin.calculateRotationCenter();
    }

    /**
     * Check if a particular Drawable is touching a particular color.
     * Unlike touching drawable, if the "tester" is invisble, we will still test.
     * @param {int} drawableID The ID of the Drawable to check.
     * @param {Array<int>} color3b Test if the Drawable is touching this color.
     * @param {Array<int>} [mask3b] Optionally mask the check to this part of Drawable.
     * @returns {boolean} True iff the Drawable is touching the color.
     */
    isTouchingColor (drawableID, color3b, mask3b) {
        const candidates = this._candidatesTouching(drawableID, this._visibleDrawList);

        let bounds;
        if (colorMatches(color3b, this._backgroundColor3b, 0)) {
            // If the color we're checking for is the background color, don't confine the check to
            // candidate drawables' bounds--since the background spans the entire stage, we must check
            // everything that lies inside the drawable.
            bounds = this._touchingBounds(drawableID);
            // e.g. empty costume, or off the stage
            if (bounds === null) return false;
        } else if (candidates.length === 0) {
            // If not checking for the background color, we can return early if there are no candidate drawables.
            return false;
        } else {
            bounds = this._candidatesBounds(candidates);
        }

        const maxPixelsForCPU = this._getMaxPixelsForCPU();

        const debugCanvasContext = this._debugCanvas && this._debugCanvas.getContext('2d');
        if (debugCanvasContext) {
            this._debugCanvas.width = bounds.width;
            this._debugCanvas.height = bounds.height;
        }

        // if there are just too many pixels to CPU render efficiently, we need to let readPixels happen
        if (bounds.width * bounds.height * (candidates.length + 1) >= maxPixelsForCPU) {
            this._isTouchingColorGpuStart(drawableID, candidates.map(({id}) => id).reverse(), bounds, color3b, mask3b);
        }

        const drawable = this._allDrawables[drawableID];
        const point = __isTouchingDrawablesPoint;
        const color = __touchingColor;
        const hasMask = Boolean(mask3b);

        drawable.updateCPURenderAttributes();

        // Masked drawable ignores ghost effect
        const effectMask = ~ShaderManager.EFFECT_INFO.ghost.mask;

        // Scratch Space - +y is top
        for (let y = bounds.bottom; y <= bounds.top; y++) {
            if (bounds.width * (y - bounds.bottom) * (candidates.length + 1) >= maxPixelsForCPU) {
                return this._isTouchingColorGpuFin(bounds, color3b, y - bounds.bottom);
            }
            for (let x = bounds.left; x <= bounds.right; x++) {
                point[1] = y;
                point[0] = x;
                // if we use a mask, check our sample color...
                if (hasMask ?
                    maskMatches(Drawable.sampleColor4b(point, drawable, color, effectMask), mask3b) :
                    drawable.isTouching(point)) {
                    this.sampleColor4b(point, candidates, color);
                    if (debugCanvasContext) {
                        debugCanvasContext.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`;
                        debugCanvasContext.fillRect(x - bounds.left, bounds.bottom - y, 1, 1);
                    }
                    // ...and the target color is drawn at this pixel
                    if (colorMatches(color, color3b, 0)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    _getMaxPixelsForCPU () {
        switch (this._useGpuMode) {
        case RenderWebGL.UseGpuModes.ForceCPU:
            return Infinity;
        case RenderWebGL.UseGpuModes.ForceGPU:
            return 0;
        case RenderWebGL.UseGpuModes.Automatic:
        default:
            return __cpuTouchingColorPixelCount;
        }
    }

    _enterDrawBackground () {
        const gl = this.gl;
        const currentShader = this._shaderManager.getShader(ShaderManager.DRAW_MODE.background, 0);
        gl.disable(gl.BLEND);
        gl.useProgram(currentShader.program);
        twgl.setBuffersAndAttributes(gl, currentShader, this._bufferInfo);
    }

    _exitDrawBackground () {
        const gl = this.gl;
        gl.enable(gl.BLEND);
    }

    _isTouchingColorGpuStart (drawableID, candidateIDs, bounds, color3b, mask3b) {
        this._doExitDrawRegion();

        const gl = this._gl;
        twgl.bindFramebufferInfo(gl, this._queryBufferInfo);

        // Limit size of viewport to the bounds around the target Drawable,
        // and create the projection matrix for the draw.
        gl.viewport(0, 0, bounds.width, bounds.height);
        const projection = twgl.m4.ortho(bounds.left, bounds.right, bounds.top, bounds.bottom, -1, 1);

        // Clear the query buffer to fully transparent. This will be the color of pixels that fail the stencil test.
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

        let extraUniforms;
        if (mask3b) {
            extraUniforms = {
                u_colorMask: [mask3b[0] / 255, mask3b[1] / 255, mask3b[2] / 255],
                u_colorMaskTolerance: MASK_TOUCHING_COLOR_TOLERANCE / 255
            };
        }

        try {
            // Using the stencil buffer, mask out the drawing to either the drawable's alpha channel
            // or pixels of the drawable which match the mask color, depending on whether a mask color is given.
            // Masked-out pixels will not be checked.
            gl.enable(gl.STENCIL_TEST);
            gl.stencilFunc(gl.ALWAYS, 1, 1);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
            gl.colorMask(false, false, false, false);
            this._drawThese(
                [drawableID],
                mask3b ?
                    ShaderManager.DRAW_MODE.colorMask :
                    ShaderManager.DRAW_MODE.silhouette,
                projection,
                {
                    extraUniforms,
                    ignoreVisibility: true, // Touching color ignores sprite visibility,
                    effectMask: ~ShaderManager.EFFECT_INFO.ghost.mask
                });

            gl.stencilFunc(gl.EQUAL, 1, 1);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            gl.colorMask(true, true, true, true);

            // Draw the background as a quad. Drawing a background with gl.clear will not mask to the stenciled area.
            this.enterDrawRegion(this._backgroundDrawRegionId);

            const uniforms = {
                u_backgroundColor: this._backgroundColor4f
            };

            const currentShader = this._shaderManager.getShader(ShaderManager.DRAW_MODE.background, 0);
            twgl.setUniforms(currentShader, uniforms);
            twgl.drawBufferInfo(gl, this._bufferInfo, gl.TRIANGLES);

            // Draw the candidate drawables on top of the background.
            this._drawThese(candidateIDs, ShaderManager.DRAW_MODE.default, projection,
                {idFilterFunc: testID => testID !== drawableID}
            );
        } finally {
            gl.colorMask(true, true, true, true);
            gl.disable(gl.STENCIL_TEST);
            this._doExitDrawRegion();
        }
    }

    _isTouchingColorGpuFin (bounds, color3b, stop) {
        const gl = this._gl;
        const pixels = new Uint8Array(Math.floor(bounds.width * (bounds.height - stop) * 4));
        gl.readPixels(0, 0, bounds.width, (bounds.height - stop), gl.RGBA, gl.UNSIGNED_BYTE, pixels);

        if (this._debugCanvas) {
            this._debugCanvas.width = bounds.width;
            this._debugCanvas.height = bounds.height;
            const context = this._debugCanvas.getContext('2d');
            const imageData = context.getImageData(0, 0, bounds.width, bounds.height - stop);
            imageData.data.set(pixels);
            context.putImageData(imageData, 0, 0);
        }

        for (let pixelBase = 0; pixelBase < pixels.length; pixelBase += 4) {
            // Transparent pixels are masked (either by the drawable's alpha channel or color mask).
            if (pixels[pixelBase + 3] !== 0 && colorMatches(color3b, pixels, pixelBase)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Check if a particular Drawable is touching any in a set of Drawables.
     * @param {int} drawableID The ID of the Drawable to check.
     * @param {?Array<int>} candidateIDs The Drawable IDs to check, otherwise all visible drawables in the renderer
     * @returns {boolean} True if the Drawable is touching one of candidateIDs.
     */
    isTouchingDrawables (drawableID, candidateIDs = this._drawList) {
        if (!this._allDrawables[drawableID]) {
            return false;
        }
        // if we are invisible we don't touch anything.
        if (!this._allDrawables[drawableID]._visible) {
            return false;
        }

        const candidates = this._candidatesTouching(drawableID,
            // even if passed an invisible drawable, we will NEVER touch it!
            candidateIDs.filter(id => this._allDrawables[id] && this._allDrawables[id]._visible));
        if (candidates.length === 0) {
            return false;
        }

        // Get the union of all the candidates intersections.
        const bounds = this._candidatesBounds(candidates);

        const drawable = this._allDrawables[drawableID];
        const point = __isTouchingDrawablesPoint;

        drawable.updateCPURenderAttributes();

        // This is an EXTREMELY brute force collision detector, but it is
        // still faster than asking the GPU to give us the pixels.
        for (let x = bounds.left; x <= bounds.right; x++) {
            // Scratch Space - +y is top
            point[0] = x;
            for (let y = bounds.bottom; y <= bounds.top; y++) {
                point[1] = y;
                if (drawable.isTouching(point)) {
                    for (let index = 0; index < candidates.length; index++) {
                        if (candidates[index].drawable.isTouching(point)) {
                            return true;
                        }
                    }
                }
            }
        }

        return false;
    }

    /**
     * Convert a client based x/y position on the canvas to a Scratch 3 world space
    * Rectangle. This creates rectangles with a radius to cover selecting multiple
     * scratch pixels with touch / small render areas.
     *
     * @param {int} centerX The client x coordinate of the picking location.
     * @param {int} centerY The client y coordinate of the picking location.
     * @param {int} [width] The client width of the touch event (optional).
     * @param {int} [height] The client width of the touch event (optional).
     * @returns {Rectangle} Scratch world space rectangle, iterate bottom <= top,
     *                      left <= right.
     */
    clientSpaceToScratchBounds (centerX, centerY, width = 1, height = 1) {
        const [clientWidth, clientHeight] = this._getClientSpaceSize();
        const [scratchCenterX, scratchCenterY] = this.clientSpaceToScratchPoint(centerX, centerY);
        const zoom = Math.sqrt((this.cameraState.cos * this.cameraState.cos) + (this.cameraState.sin * this.cameraState.sin)) || 1;

        const clientToScratchX = (this._nativeSize[0] / clientWidth) / zoom;
        const clientToScratchY = (this._nativeSize[1] / clientHeight) / zoom;

        width *= clientToScratchX;
        height *= clientToScratchY;

        width = Math.max(1, Math.min(Math.round(width), MAX_TOUCH_SIZE[0]));
        height = Math.max(1, Math.min(Math.round(height), MAX_TOUCH_SIZE[1]));
        const x = scratchCenterX - ((width - 1) / 2);
        const y = scratchCenterY + ((height - 1) / 2);

        const xOfs = (width % 2) ? 0 : -0.5;
        // y is offset +0.5
        const yOfs = (height % 2) ? 0 : -0.5;

        const bounds = new Rectangle();
        bounds.initFromBounds(
            Math.floor(x + xOfs),
            Math.floor(x + xOfs + width - 1),
            Math.ceil(y - height + 1 + yOfs),
            Math.ceil(y + yOfs)
        );
        return bounds;
    }

    /**
     * Determine if the drawable is touching a client based x/y.  Helper method for sensing
     * touching mouse-pointer.  Ignores visibility.
     *
     * @param {int} drawableID The ID of the drawable to check.
     * @param {int} centerX The client x coordinate of the picking location.
     * @param {int} centerY The client y coordinate of the picking location.
     * @param {int} [touchWidth] The client width of the touch event (optional).
     * @param {int} [touchHeight] The client height of the touch event (optional).
     * @returns {boolean} If the drawable has any pixels that would draw in the touch area
     */
    drawableTouching (drawableID, centerX, centerY, touchWidth, touchHeight) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            return false;
        }
        const bounds = this.clientSpaceToScratchBounds(centerX, centerY, touchWidth, touchHeight);

        const drawableBounds = drawable.getFastBounds();
        drawableBounds.snapToInt();
        if (!drawableBounds.intersects(bounds)) {
            return false;
        }

        drawable.updateCPURenderAttributes();

        const worldPos = twgl.v3.create();
        for (worldPos[1] = bounds.bottom; worldPos[1] <= bounds.top; worldPos[1]++) {
            for (worldPos[0] = bounds.left; worldPos[0] <= bounds.right; worldPos[0]++) {
                if (drawable.isTouching(worldPos)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Detect which sprite, if any, is at the given location.
     * This function will pick all drawables that are visible, unless specific
     * candidate drawable IDs are provided.  Used for determining what is clicked
     * or dragged.  Will not select hidden / ghosted sprites.
     *
     * @param {int} centerX The client x coordinate of the picking location.
     * @param {int} centerY The client y coordinate of the picking location.
     * @param {int} [touchWidth] The client width of the touch event (optional).
     * @param {int} [touchHeight] The client height of the touch event (optional).
     * @param {Array<int>} [candidateIDs] The Drawable IDs to pick from, otherwise all visible drawables.
     * @returns {int} The ID of the topmost Drawable under the picking location, or
     * RenderConstants.ID_NONE if there is no Drawable at that location.
     */
    pick (centerX, centerY, touchWidth, touchHeight, candidateIDs) {
        const bounds = this.clientSpaceToScratchBounds(centerX, centerY, touchWidth, touchHeight);
        if (bounds.left === -Infinity || bounds.bottom === -Infinity) {
            return RenderConstants.ID_NONE;
        }

        candidateIDs = (candidateIDs || this._drawList).filter(id => {
            const drawable = this._allDrawables[id];
            if (!drawable) {
                return false;
            }
            if (!candidateIDs && !drawable.interactive) {
                return false;
            }
            // default pick list ignores visible and ghosted sprites.
            if (drawable.getVisible() && drawable.getUniforms().u_ghost !== 0) {
                const drawableBounds = drawable.getFastBounds();
                const inRange = bounds.intersects(drawableBounds);
                if (!inRange) return false;

                drawable.updateCPURenderAttributes();
                return true;
            }
            return false;
        });
        if (candidateIDs.length === 0) {
            return RenderConstants.ID_NONE;
        }

        const hits = [];
        const worldPos = twgl.v3.create(0, 0, 0);
        // Iterate over the scratch pixels and check if any candidate can be
        // touched at that point.
        for (worldPos[1] = bounds.bottom; worldPos[1] <= bounds.top; worldPos[1]++) {
            for (worldPos[0] = bounds.left; worldPos[0] <= bounds.right; worldPos[0]++) {

                // Check candidates in the reverse order they would have been
                // drawn. This will determine what candiate's silhouette pixel
                // would have been drawn at the point.
                for (let d = candidateIDs.length - 1; d >= 0; d--) {
                    const id = candidateIDs[d];
                    const drawable = this._allDrawables[id];
                    if (!drawable) {
                        continue;
                    }
                    if (drawable.isTouching(worldPos)) {
                        hits[id] = (hits[id] || 0) + 1;
                        break;
                    }
                }
            }
        }

        // Bias toward selecting anything over nothing
        hits[RenderConstants.ID_NONE] = 0;

        let hit = RenderConstants.ID_NONE;
        for (const hitID in hits) {
            if (Object.prototype.hasOwnProperty.call(hits, hitID) && (hits[hitID] > hits[hit])) {
                hit = hitID;
            }
        }

        return Number(hit);
    }

    /**
     * @typedef DrawableExtraction
     * @property {ImageData} data Raw pixel data for the drawable
     * @property {number} x The x coordinate of the drawable's bounding box's top-left corner, in 'CSS pixels'
     * @property {number} y The y coordinate of the drawable's bounding box's top-left corner, in 'CSS pixels'
     * @property {number} width The drawable's bounding box width, in 'CSS pixels'
     * @property {number} height The drawable's bounding box height, in 'CSS pixels'
     */

    /**
     * Return a drawable's pixel data and bounds in screen space.
     * @param {int} drawableID The ID of the drawable to get pixel data for
     * @return {DrawableExtraction} Data about the picked drawable
     */
    extractDrawableScreenSpace (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) throw new Error(`Could not extract drawable with ID ${drawableID}; it does not exist`);

        this._doExitDrawRegion();

        const nativeCenterX = this._nativeSize[0] * 0.5;
        const nativeCenterY = this._nativeSize[1] * 0.5;

        const scratchBounds = drawable.getFastBounds();

        const canvas = this.canvas;
        // Ratio of the screen-space scale of the stage's canvas to the "native size" of the stage
        const scaleFactor = canvas.width / this._nativeSize[0];

        // Bounds of the extracted drawable, in "canvas pixel space"
        // (origin is 0, 0, destination is the canvas width, height).
        const canvasSpaceBounds = new Rectangle();
        canvasSpaceBounds.initFromBounds(
            (scratchBounds.left + nativeCenterX) * scaleFactor,
            (scratchBounds.right + nativeCenterX) * scaleFactor,
            // in "canvas space", +y is down, but Rectangle methods assume bottom < top, so swap them
            (nativeCenterY - scratchBounds.top) * scaleFactor,
            (nativeCenterY - scratchBounds.bottom) * scaleFactor
        );
        canvasSpaceBounds.snapToInt();

        // undo the transformation to transform the bounds, snapped to "canvas-pixel space", back to "Scratch space"
        // We have to transform -> snap -> invert transform so that the "Scratch-space" bounds are snapped in
        // "canvas-pixel space".
        scratchBounds.initFromBounds(
            (canvasSpaceBounds.left / scaleFactor) - nativeCenterX,
            (canvasSpaceBounds.right / scaleFactor) - nativeCenterX,
            nativeCenterY - (canvasSpaceBounds.top / scaleFactor),
            nativeCenterY - (canvasSpaceBounds.bottom / scaleFactor)
        );

        const gl = this._gl;

        // Set a reasonable max limit width and height for the bufferInfo bounds
        const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        const clampedWidth = Math.min(MAX_EXTRACTED_DRAWABLE_DIMENSION, canvasSpaceBounds.width, maxTextureSize);
        const clampedHeight = Math.min(MAX_EXTRACTED_DRAWABLE_DIMENSION, canvasSpaceBounds.height, maxTextureSize);

        // Make a new bufferInfo since this._queryBufferInfo is limited to 480x360
        const bufferInfo = twgl.createFramebufferInfo(gl, [{format: gl.RGBA}], clampedWidth, clampedHeight);

        try {
            twgl.bindFramebufferInfo(gl, bufferInfo);

            // Limit size of viewport to the bounds around the target Drawable,
            // and create the projection matrix for the draw.
            gl.viewport(0, 0, clampedWidth, clampedHeight);
            const projection = twgl.m4.ortho(
                scratchBounds.left,
                scratchBounds.right,
                scratchBounds.top,
                scratchBounds.bottom,
                -1, 1
            );

            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this._drawThese([drawableID], ShaderManager.DRAW_MODE.straightAlpha, projection,
                {
                    // Don't apply the ghost effect. TODO: is this an intentional design decision?
                    effectMask: ~ShaderManager.EFFECT_INFO.ghost.mask,
                    // We're doing this in screen-space, so the framebuffer dimensions should be those of the canvas in
                    // screen-space. This is used to ensure SVG skins are rendered at the proper resolution.
                    framebufferWidth: canvas.width,
                    framebufferHeight: canvas.height
                });

            const data = new Uint8Array(Math.floor(clampedWidth * clampedHeight * 4));
            gl.readPixels(0, 0, clampedWidth, clampedHeight, gl.RGBA, gl.UNSIGNED_BYTE, data);
            // readPixels can only read into a Uint8Array, but ImageData has to take a Uint8ClampedArray.
            // We can share the same underlying buffer between them to avoid having to copy any data.
            const imageData = new ImageData(new Uint8ClampedArray(data.buffer), clampedWidth, clampedHeight);

            // On high-DPI devices, the canvas' width (in canvas pixels) will be larger than its width in CSS pixels.
            // We want to return the CSS-space bounds,
            // so take into account the ratio between the canvas' pixel dimensions and its layout dimensions.
            // This is usually the same as 1 / window.devicePixelRatio, but if e.g. you zoom your browser window without
            // the canvas resizing, then it'll differ.
            const ratio = canvas.getBoundingClientRect().width / canvas.width;

            return {
                imageData,
                // CSS-pixel position of the sprite's bounding box in unrotated screen space.
                // positionDragCanvas() applies the camera CSS transform on top of this.
                x: canvasSpaceBounds.left * ratio,
                y: canvasSpaceBounds.bottom * ratio,
                width: canvasSpaceBounds.width * ratio,
                height: canvasSpaceBounds.height * ratio,
                // Scratch world-space bounds (snapped to canvas pixels) for pick-point math.
                scratchBounds: {
                    left: scratchBounds.left,
                    right: scratchBounds.right,
                    top: scratchBounds.top,
                    bottom: scratchBounds.bottom
                }
            };
        } finally {
            gl.deleteFramebuffer(bufferInfo.framebuffer);
        }
    }

    /**
     * @typedef ColorExtraction
     * @property {Uint8Array} data Raw pixel data for the drawable
     * @property {int} width Drawable bounding box width
     * @property {int} height Drawable bounding box height
     * @property {object} color Color object with RGBA properties at picked location
     */

    /**
     * Return drawable pixel data and color at a given position
     * @param {int} x The client x coordinate of the picking location.
     * @param {int} y The client y coordinate of the picking location.
     * @param {int} radius The client radius to extract pixels with.
     * @return {?ColorExtraction} Data about the picked color
     */
    extractColor (x, y, radius) {
        this._doExitDrawRegion();

        const [scratchXFloat, scratchYFloat] = this.clientSpaceToScratchPoint(x, y);
        const scratchX = Math.round(scratchXFloat);
        const scratchY = Math.round(scratchYFloat);

        const gl = this._gl;
        twgl.bindFramebufferInfo(gl, this._queryBufferInfo);

        const bounds = new Rectangle();
        bounds.initFromBounds(scratchX - radius, scratchX + radius, scratchY - radius, scratchY + radius);

        const pickX = scratchX - bounds.left;
        const pickY = bounds.top - scratchY;

        gl.viewport(0, 0, bounds.width, bounds.height);
        const projection = twgl.m4.ortho(bounds.left, bounds.right, bounds.top, bounds.bottom, -1, 1);

        // Context expects pre-multiplied colors.
        gl.clearColor(
            this._backgroundColor4f[0],
            this._backgroundColor4f[1],
            this._backgroundColor4f[2],
            this._backgroundColor4f[3]
        );
        gl.clear(gl.COLOR_BUFFER_BIT);
        this._drawThese(this._drawList, ShaderManager.DRAW_MODE.default, projection);

        const data = new Uint8Array(Math.floor(bounds.width * bounds.height * 4));
        gl.readPixels(0, 0, bounds.width, bounds.height, gl.RGBA, gl.UNSIGNED_BYTE, data);

        const pixelBase = Math.floor(4 * ((pickY * bounds.width) + pickX));
        const color = {
            r: data[pixelBase],
            g: data[pixelBase + 1],
            b: data[pixelBase + 2],
            a: data[pixelBase + 3]
        };

        if (this._debugCanvas) {
            this._debugCanvas.width = bounds.width;
            this._debugCanvas.height = bounds.height;
            const ctx = this._debugCanvas.getContext('2d');
            const imageData = ctx.createImageData(bounds.width, bounds.height);
            imageData.data.set(data);
            ctx.putImageData(imageData, 0, 0);
            ctx.strokeStyle = 'black';
            ctx.fillStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a})`;
            ctx.rect(pickX - 4, pickY - 4, 8, 8);
            ctx.fill();
            ctx.stroke();
        }

        return {
            data: data,
            width: bounds.width,
            height: bounds.height,
            color: color
        };
    }

    /**
     * Get the candidate bounding box for a touching query.
     * @param {int} drawableID ID for drawable of query.
     * @return {?Rectangle} Rectangle bounds for touching query, or null.
     */
    _touchingBounds (drawableID) {
        const drawable = this._allDrawables[drawableID];

        /** @todo remove this once URL-based skin setting is removed. */
        if (!drawable.skin || !drawable.skin.getTexture([100, 100])) return null;

        const bounds = drawable.getFastBounds();

        // Limit queries to the stage size.
        if (!this.offscreenTouching) {
            bounds.clamp(this._xLeft, this._xRight, this._yBottom, this._yTop);
        }

        // Use integer coordinates for queries - weird things happen
        // when you provide float width/heights to gl.viewport and projection.
        bounds.snapToInt();

        if (bounds.width === 0 || bounds.height === 0) {
            // No space to query.
            return null;
        }
        return bounds;
    }

    /**
     * Filter a list of candidates for a touching query into only those that
     * could possibly intersect the given bounds.
     * @param {int} drawableID - ID for drawable of query.
     * @param {Array<int>} candidateIDs - Candidates for touching query.
     * @return {?Array< {id, drawable, intersection} >} Filtered candidates with useful data.
     */
    _candidatesTouching (drawableID, candidateIDs) {
        const bounds = this._touchingBounds(drawableID);
        const result = [];
        if (bounds === null) {
            return result;
        }
        // iterate through the drawables list BACKWARDS - we want the top most item to be the first we check
        for (let index = candidateIDs.length - 1; index >= 0; index--) {
            const id = candidateIDs[index];
            if (id !== drawableID) {
                const drawable = this._allDrawables[id];
                // Text bubbles aren't considered in "touching" queries
                if (drawable.skin instanceof TextBubbleSkin) continue;
                if (drawable.skin && drawable._visible) {
                    // If private skin access is disabled, do not allow projects to use touching blocks to guess the
                    // contents of a private skin.
                    if (!this.allowPrivateSkinAccess && drawable.skin.private) continue;

                    // Update the CPU position data
                    drawable.updateCPURenderAttributes();
                    const candidateBounds = drawable.getFastBounds();

                    // Push bounds out to integers. If a drawable extends out into half a pixel, that half-pixel still
                    // needs to be tested. Plus, in some areas we construct another rectangle from the union of these,
                    // and iterate over its pixels (width * height). Turns out that doesn't work so well when the
                    // width/height aren't integers.
                    candidateBounds.snapToInt();

                    if (bounds.intersects(candidateBounds)) {
                        result.push({
                            id,
                            drawable,
                            intersection: Rectangle.intersect(bounds, candidateBounds)
                        });
                    }
                }
            }
        }
        return result;
    }

    /**
     * Helper to get the union bounds from a set of candidates returned from the above method
     * @private
     * @param {Array<object>} candidates info from _candidatesTouching
     * @return {Rectangle} the outer bounding box union
     */
    _candidatesBounds (candidates) {
        return candidates.reduce((memo, {intersection}) => {
            if (!memo) {
                return intersection;
            }
            // store the union of the two rectangles in our static rectangle instance
            return Rectangle.union(memo, intersection, __candidatesBounds);
        }, null);
    }

    /**
     * Update a drawable's skin.
     * @param {number} drawableID The drawable's id.
     * @param {number} skinId The skin to update to.
     */
    updateDrawableSkinId (drawableID, skinId) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.skin = this._allSkins[skinId];
    }

    /**
     * Update a drawable's clip mask skin.
     * @param {number} drawableID The drawable's id.
     * @param {?number} skinId The mask skin to update to, or null to clear.
     */
    updateDrawableClipMaskSkinId (drawableID, skinId) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateClipMaskSkin(typeof skinId === 'number' ? this._allSkins[skinId] : null);
    }

    /**
     * Update the stage-coordinate position of a drawable's clip mask.
     * @param {number} drawableID The drawable's id.
     * @param {?Array<number>} position [x, y] in stage coordinates, or null to follow the sprite.
     */
    updateDrawableClipMaskPosition (drawableID, position) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateClipMaskPosition(position);
    }

    /**
     * Update a drawable's clip mask source drawable.
     * When set, the mask silhouette and transform are read from the source drawable.
     * @param {number} drawableID The target drawable id.
     * @param {?number} sourceDrawableID The source drawable id, or null to clear.
     */
    updateDrawableClipMaskSourceDrawableId (drawableID, sourceDrawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        const sourceDrawable = typeof sourceDrawableID === 'number' ? this._allDrawables[sourceDrawableID] : null;
        drawable.updateClipMaskSourceDrawable(sourceDrawable || null);
    }

    /**
     * Update a drawable's viewport skin.
     * This is a dedicated sampler channel for extensions and does not interfere with clip masks.
     * @param {number} drawableID The drawable's id.
     * @param {?number} skinId The viewport skin id, or null to clear.
     */
    updateDrawableViewportSkinId (drawableID, skinId) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateViewportSkin(typeof skinId === 'number' ? this._allSkins[skinId] : null);
    }

    /**
     * Update a drawable's viewport anchor in neutral stage UV space.
     * @param {number} drawableID The drawable's id.
     * @param {number} x neutral stage UV x.
     * @param {number} y neutral stage UV y.
     */
    updateDrawableViewportAnchor (drawableID, x, y) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateViewportAnchor(x, y);
    }

    /**
     * Enable/disable renderer-managed scene viewport texture for a drawable.
     * @param {number} drawableID drawable id.
     * @param {boolean} enabled whether to use scene viewport texture.
     */
    updateDrawableUseSceneViewportTexture (drawableID, enabled) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateUseSceneViewportTexture(enabled);
    }

    /**
     * Update a drawable's stage-coordinate clipping rectangle.
     * @param {number} drawableID The drawable's id.
     * @param {?Array<number>} box [x1, y1, x2, y2] in stage pixels, or null to clear.
     */
    updateDrawableClipBox (drawableID, box) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateClipBox(box);
    }

    /**
     * Update a drawable's blend mode.
     * @param {number} drawableID The drawable's id.
     * @param {string} mode The blend mode.
     */
    updateDrawableBlendMode (drawableID, mode) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateBlendMode(mode);
    }

    /**
     * Update a drawable's blend amount.
     * @param {number} drawableID The drawable's id.
     * @param {number} amount The blend amount percentage.
     */
    updateDrawableBlendAmount (drawableID, amount) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateBlendAmount(amount);
    }

    /**
     * Update a drawable's blend target drawable ID.
     * @param {number} drawableID The drawable's id.
     * @param {?number} targetDrawableID The target drawable ID, or null for screen.
     */
    updateDrawableBlendTarget (drawableID, targetDrawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateBlendTargetDrawableIDs(Number.isInteger(targetDrawableID) ? [targetDrawableID] : []);
    }

    /**
     * Update a drawable's blend target drawable IDs.
     * @param {number} drawableID The drawable's id.
     * @param {Array<object>} targetConfigs The target configs ({drawableID, mode}), or [] for none.
     */
    updateDrawableBlendTargets (drawableID, targetConfigs) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateBlendTargetConfigs(targetConfigs);
    }

    /**
     * Update a drawable's position.
     * @param {number} drawableID The drawable's id.
     * @param {Array.<number>} position The new position.
     */
    updateDrawablePosition (drawableID, position) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updatePosition(position);
    }

    /**
     * Update a drawable's position with exact floating-point coordinates.
     * This bypasses Drawable.updatePosition's integer rounding when not in
     * high-quality mode.
     * @param {number} drawableID The drawable's id.
     * @param {Array.<number>} position The new exact position.
     */
    updateDrawablePositionExact (drawableID, position) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        if (drawable._position[0] !== position[0] || drawable._position[1] !== position[1]) {
            drawable._position[0] = position[0];
            drawable._position[1] = position[1];
            this.dirty = true;
            drawable.setTransformDirty();
        }
    }

    /**
     * Update a drawable's direction.
     * @param {number} drawableID The drawable's id.
     * @param {number} direction A new direction.
     */
    updateDrawableDirection (drawableID, direction) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateDirection(direction);
    }

    /**
     * Update a drawable's scale.
     * @param {number} drawableID The drawable's id.
     * @param {Array.<number>} scale A new scale.
     */
    updateDrawableScale (drawableID, scale) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateScale(scale);
    }

    /**
     * Update a drawable's direction and scale together.
     * @param {number} drawableID The drawable's id.
     * @param {number} direction A new direction.
     * @param {Array.<number>} scale A new scale.
     */
    updateDrawableDirectionScale (drawableID, direction, scale) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateDirection(direction);
        drawable.updateScale(scale);
    }

    /**
     * Update a drawable's skew.
     * @param {number} drawableID The drawable's id.
      * @param {Array.<number>} skew New skew offsets in stage pixels [skewX, skewY].
     */
    updateDrawableSkew (drawableID, skew) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateSkew(skew);
    }

    /**
     * Update a drawable's direction, scale, and skew together.
     * @param {number} drawableID The drawable's id.
     * @param {number} direction A new direction.
     * @param {Array.<number>} scale A new scale.
     * @param {Array.<number>} skew New skew offsets in stage pixels [skewX, skewY].
     */
    updateDrawableDirectionScaleSkew (drawableID, direction, scale, skew) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateDirection(direction);
        drawable.updateScale(scale);
        drawable.updateSkew(skew);
    }

    /**
     * Update a drawable's visibility.
     * @param {number} drawableID The drawable's id.
     * @param {boolean} visible Will the drawable be visible?
     */
    updateDrawableVisible (drawableID, visible) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateVisible(visible);
    }

    /**
     * Update a drawable's visual effect.
     * @param {number} drawableID The drawable's id.
     * @param {string} effectName The effect to change.
     * @param {number} value A new effect value.
     */
    updateDrawableEffect (drawableID, effectName, value) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateEffect(effectName, value);
    }

    /**
     * Register a custom sprite shader effect.
     * @param {string} effectName The effect's unique name.
     * @param {object} effectInfo Metadata and shader code snippets used by ShaderManager.
     * @returns {string} The normalized effect name.
     */
    registerSpriteShaderEffect (effectName, effectInfo = {}) {
        const normalizedEffectName = this._shaderManager.registerEffect(effectName, effectInfo);

        // Initialize default uniform values on existing drawables.
        for (const drawable of this._allDrawables) {
            if (!drawable) continue;
            drawable.updateEffect(normalizedEffectName, 0);
        }

        this.dirty = true;
        return normalizedEffectName;
    }

    /**
     * Update the position, direction, scale, or effect properties of this Drawable.
     * @deprecated Use specific updateDrawable* methods instead.
     * @param {int} drawableID The ID of the Drawable to update.
     * @param {object.<string,*>} properties The new property values to set.
     */
    updateDrawableProperties (drawableID, properties) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            /**
             * @todo(https://github.com/LLK/scratch-vm/issues/2288) fix whatever's wrong in the VM which causes this, then add a warning or throw here.
             * Right now this happens so much on some projects that a warning or exception here can hang the browser.
             */
            return;
        }
        if ('skinId' in properties) {
            this.updateDrawableSkinId(drawableID, properties.skinId);
        }
        if ('clipMaskSkinId' in properties) {
            this.updateDrawableClipMaskSkinId(drawableID, properties.clipMaskSkinId);
        }
        if ('clipMaskSourceDrawableId' in properties) {
            this.updateDrawableClipMaskSourceDrawableId(drawableID, properties.clipMaskSourceDrawableId);
        }
        if ('viewportSkinId' in properties) {
            this.updateDrawableViewportSkinId(drawableID, properties.viewportSkinId);
        }
        if ('useSceneViewportTexture' in properties) {
            this.updateDrawableUseSceneViewportTexture(drawableID, properties.useSceneViewportTexture);
        }
        if ('viewportAnchor' in properties && Array.isArray(properties.viewportAnchor)) {
            this.updateDrawableViewportAnchor(drawableID, properties.viewportAnchor[0], properties.viewportAnchor[1]);
        } else if ('viewportX' in properties || 'viewportY' in properties) {
            const drawableForAnchor = this._allDrawables[drawableID];
            if (drawableForAnchor) {
                this.updateDrawableViewportAnchor(
                    drawableID,
                    'viewportX' in properties ? properties.viewportX : drawableForAnchor.getUniforms().u_viewportx,
                    'viewportY' in properties ? properties.viewportY : drawableForAnchor.getUniforms().u_viewporty
                );
            }
        }
        drawable.updateProperties(properties);
    }

    /**
     * @returns {boolean} whether any drawable currently uses scene viewport texture.
     * @private
     */
    _hasSceneViewportConsumers () {
        for (let i = 0; i < this._drawList.length; i++) {
            const drawable = this._allDrawables[this._drawList[i]];
            if (!drawable || !drawable.skin || !drawable.getVisible()) continue;
            if (drawable.useSceneViewportTexture) return true;
        }
        return false;
    }

    /**
     * Ensure internal scene viewport skin exists.
     * @returns {?number} skin id.
     * @private
     */
    _ensureSceneViewportSkinId () {
        const gl = this._gl;
        if (!Number.isInteger(this._sceneViewportSkinId) || !this._allSkins[this._sceneViewportSkinId]) {
            this._sceneViewportSkinId = this.createViewportSkin(gl.canvas.width, gl.canvas.height);
        }
        return this._sceneViewportSkinId;
    }

    /**
     * Render the source scene for viewport sprites into internal texture.
     * @private
     */
    _renderSceneViewportTexture () {
        const skinId = this._ensureSceneViewportSkinId();
        if (!Number.isInteger(skinId)) return;

        const excluded = [];
        for (let i = 0; i < this._drawList.length; i++) {
            const drawableID = this._drawList[i];
            const drawable = this._allDrawables[drawableID];
            if (drawable && drawable.useSceneViewportTexture && drawable.skin && drawable.getVisible()) {
                excluded.push(drawableID);
            }
        }

        if (excluded.length === 0) return;

        this.captureStageToViewportSkin(skinId, {
            excludeDrawableIDs: excluded,
            neutralCamera: true,
            skipPrivateSkins: false
        });
    }

    /**
     * Update the position object's x & y members to keep the drawable fenced in view.
     * @param {int} drawableID - The ID of the Drawable to update.
     * @param {Array.<number, number>} position to be fenced - An array of type [x, y]
     * @return {Array.<number, number>} The fenced position as an array [x, y]
     */
    getFencedPositionOfDrawable (drawableID, position) {
        let x = position[0];
        let y = position[1];

        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            // @todo(https://github.com/LLK/scratch-vm/issues/2288) fix whatever's wrong in the VM which causes this, then add a warning or throw here.
            // Right now this happens so much on some projects that a warning or exception here can hang the browser.
            return [x, y];
        }

        const dx = x - drawable._position[0];
        const dy = y - drawable._position[1];
        const aabb = drawable._skin.getFenceBounds(drawable, __fenceBounds);
        const inset = Math.floor(Math.min(aabb.width, aabb.height) / 2);

        if (drawable._fenceReach !== Infinity) {
            if (Number.isNaN(inset)) {
                // Disable fast fencing for this drawable because it's gotten itself into a strange and invalid spot.
                drawable._fenceReach = -Infinity;
            } else if (drawable._fenceReach === -Infinity) {
                // It went somewhere normal. Allow fast fencing again.
                drawable._fenceReach = drawable._calculateFenceReach();
            }
        }

        const sx = this._xRight - Math.min(RenderConstants.FENCE_WIDTH, inset);
        if (aabb.right + dx < -sx) {
            x = Math.ceil(drawable._position[0] - (sx + aabb.right));
        } else if (aabb.left + dx > sx) {
            x = Math.floor(drawable._position[0] + (sx - aabb.left));
        }
        const sy = this._yTop - Math.min(RenderConstants.FENCE_WIDTH, inset);
        if (aabb.top + dy < -sy) {
            y = Math.ceil(drawable._position[1] - (sy + aabb.top));
        } else if (aabb.bottom + dy > sy) {
            y = Math.floor(drawable._position[1] + (sy - aabb.bottom));
        }

        return [x, y];
    }

    /**
     * Clear a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     */
    penClear (penSkinID) {
        this.dirty = true;
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        skin.clear();
        this._setPenLastCamera(penSkinID, this.cameraState.x, this.cameraState.y);
    }

    /**
     * Draw a point on a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {PenAttributes} penAttributes - how the point should be drawn.
     * @param {number} x - the X coordinate of the point to draw.
     * @param {number} y - the Y coordinate of the point to draw.
     */
    penPoint (penSkinID, penAttributes, x, y) {
        this.dirty = true;
        this._syncPenDrawablesToCamera();
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        const point = this._cameraLockPenPoint(x, y);
        skin.drawPoint(penAttributes, point[0], point[1]);
        this._setPenLastCamera(penSkinID, this.cameraState.x, this.cameraState.y);
    }

    /**
     * Draw many points on a pen layer in one call.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {PenAttributes} penAttributes - how points should be drawn.
     * @param {Float32Array|Array<number>} points - interleaved x/y pairs.
     * @param {number=} count - optional number of points to draw.
     */
    penPoints (penSkinID, penAttributes, points, count) {
        this.dirty = true;
        this._syncPenDrawablesToCamera();
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        skin.drawPoints(penAttributes, this._cameraLockPenPoints(points, count), count);
        this._setPenLastCamera(penSkinID, this.cameraState.x, this.cameraState.y);
    }

    /**
     * Clear a particle layer.
     * @param {int} particleSkinID - the unique ID of a ParticleSkin.
     */
    particleClear (particleSkinID) {
        this.dirty = true;
        const skin = /** @type {ParticleSkin} */ this._allSkins[particleSkinID];
        skin.clear();
    }

    /**
     * Draw many particle points in one call.
     * @param {int} particleSkinID - the unique ID of a ParticleSkin.
     * @param {{diameter?: number, color4f?: Array<number>}} particleAttributes - how points should be drawn.
     * @param {Float32Array|Array<number>} points - interleaved x/y pairs.
     * @param {number=} count - optional number of points to draw.
     */
    particlePoints (particleSkinID, particleAttributes, points, count) {
        this.dirty = true;
        const skin = /** @type {ParticleSkin} */ this._allSkins[particleSkinID];
        skin.drawPoints(particleAttributes, points, count);
    }

    /**
     * Draw velocity-oriented particle streaks in one call.
     * @param {int} particleSkinID - the unique ID of a ParticleSkin.
     * @param {{diameter?: number, color4f?: Array<number>}} particleAttributes - how streaks should be drawn.
     * @param {Float32Array|Array<number>} points - interleaved x/y pairs.
     * @param {Float32Array|Array<number>} velocities - interleaved vx/vy pairs.
     * @param {number=} count - optional number of streaks to draw.
     * @param {number=} stretch - scalar applied to velocity for streak length.
     */
    particleVelocityPoints (particleSkinID, particleAttributes, points, velocities, count, stretch) {
        this.dirty = true;
        const skin = /** @type {ParticleSkin} */ this._allSkins[particleSkinID];
        skin.drawVelocityPoints(particleAttributes, points, velocities, count, stretch);
    }

    /**
     * Draw flame-styled particles in one call.
     * @param {int} particleSkinID - the unique ID of a ParticleSkin.
     * @param {{diameter?: number, color4f?: Array<number>}} particleAttributes draw attributes.
     * @param {Float32Array|Array<number>} points interleaved x/y pairs.
     * @param {Float32Array|Array<number>} velocities interleaved vx/vy pairs.
     * @param {Float32Array|Array<number>} seeds per-particle seed values.
     * @param {number=} count optional number of particles to draw.
     * @param {object=} options flame rendering options.
     */
    particleFlamePoints (particleSkinID, particleAttributes, points, velocities, seeds, count, options) {
        this.dirty = true;
        const skin = /** @type {ParticleSkin} */ this._allSkins[particleSkinID];
        skin.drawFlamePoints(particleAttributes, points, velocities, seeds, count, options);
    }

    /**
     * Emit particles into a pooled particle system.
     * This keeps the hot spawn loop in renderer space so extensions can stay lightweight.
     * @param {object} system particle system state object.
     * @param {number} count requested particles to emit.
     * @param {function(object): number} pickLayerIndex callback to select a layer index.
     * @param {function(object, object): Array<number>} sampleSpawnOffset callback to sample spawn offsets.
     * @returns {number} number of particles emitted.
     */
    particleEmitToPool (system, count, pickLayerIndex, sampleSpawnOffset) {
        if (!system || !system.pool || count <= 0) return 0;

        const pool = system.pool;
        const toSpawn = Math.min(count, pool.freeCount);
        const dropped = count - toSpawn;
        if (dropped > 0) {
            system.droppedParticles += dropped;
        }

        for (let i = 0; i < toSpawn; i++) {
            const id = pool.freeStack[--pool.freeCount];
            pool.alive[id] = 1;
            pool.liveCount += 1;

            const layerIndex = pickLayerIndex(system);
            const layer = system.layers[layerIndex] || system.layers[0];
            pool.layerIndex[id] = layerIndex;

            const spread = Math.min(360, Math.max(0, layer.spread || 0));
            const baseAngle = ((layer.direction || 0) * Math.PI) / 180;
            const angle = baseAngle + (((Math.random() - 0.5) * spread * Math.PI) / 180);
            const speedJitter = 0.7 + (Math.random() * 0.7);
            const lifeJitter = 0.75 + (Math.random() * 0.6);
            const sizeJitter = 0.7 + (Math.random() * 0.8);
            const speed = system.speed * layer.speedScale * speedJitter;
            const spawnOffset = sampleSpawnOffset(system, layer);

            pool.x[id] = spawnOffset[0];
            pool.y[id] = spawnOffset[1];
            if (pool.spawnX) {
                pool.spawnX[id] = spawnOffset[0];
            }
            pool.vx[id] = Math.cos(angle) * speed;
            pool.vy[id] = Math.sin(angle) * speed;
            pool.age[id] = 0;
            pool.lifetime[id] = Math.max(0.05, system.lifetime * layer.lifetimeScale * lifeJitter);
            pool.size[id] = Math.max(0.1, system.size * layer.sizeScale * sizeJitter);
            pool.seed[id] = Math.random();
        }

        system.emittedParticles += toSpawn;
        return toSpawn;
    }

    /**
     * Step pooled particles forward by one simulation dt.
     * @param {object} system particle system state object.
     * @param {number} dt fixed simulation delta time in seconds.
     * @param {number} gravityForceScale global gravity scalar from extension/runtime config.
     * @param {boolean} isFirePreset whether fire-specific shaping should be applied.
     * @returns {number} live particle count after step.
     */
    particleStepPool (system, dt, gravityForceScale, isFirePreset) {
        if (!system || !system.pool) return 0;

        const pool = system.pool;
        const windStrength = Math.max(0, Number(system.windStrength) || 0);
        const rawExposure = Number(system.windExposure);
        const windExposure = Number.isFinite(rawExposure) ? Math.max(0, Math.min(1, rawExposure)) : 1;
        const windGust = Math.max(0, Number(system.windGust) || 0);
        const windRadians = ((Number(system.windDirection) || 0) * Math.PI) / 180;
        const baseWindX = Math.cos(windRadians) * windStrength * windExposure;
        const baseWindY = Math.sin(windRadians) * windStrength * windExposure;

        for (let i = 0; i < pool.capacity; i++) {
            if (!pool.alive[i]) continue;

            const layer = system.layers[pool.layerIndex[i]] || system.layers[0];
            const gravity = system.gravity * gravityForceScale * (layer ? layer.gravityScale : 1);
            const drag = Math.max(0, system.drag * (layer ? layer.dragScale : 1));
            const turbulence = system.turbulence * (layer ? layer.turbulenceScale : 1);
            const windInfluence = layer && Number.isFinite(layer.windInfluence) ? layer.windInfluence : 1;
            const dragFactor = Math.max(0, 1 - (drag * dt));

            pool.age[i] += dt;
            if (pool.age[i] >= pool.lifetime[i]) {
                pool.alive[i] = 0;
                pool.freeStack[pool.freeCount++] = i;
                pool.liveCount -= 1;
                continue;
            }

            const lifeT = pool.lifetime[i] > 0 ? (pool.age[i] / pool.lifetime[i]) : 1;
            const noiseX = Math.sin((pool.age[i] * 7.0) + (pool.seed[i] * 41.0));
            const noiseY = Math.cos((pool.age[i] * 5.3) + (pool.seed[i] * 73.0));
            pool.vx[i] += noiseX * turbulence * dt;
            pool.vy[i] += (noiseY * turbulence * dt) + (gravity * dt);

            if (windInfluence > 0 && (baseWindX !== 0 || baseWindY !== 0 || windGust !== 0)) {
                const gustX = Math.sin((pool.age[i] * 3.7) + (pool.seed[i] * 23.0)) * windGust;
                const gustY = Math.cos((pool.age[i] * 2.9) + (pool.seed[i] * 17.0)) * (windGust * 0.35);
                pool.vx[i] += (baseWindX + gustX) * windInfluence * dt;
                pool.vy[i] += (baseWindY + gustY) * windInfluence * dt;
            }

            if (isFirePreset) {
                const spawnColumnX = pool.spawnX ? pool.spawnX[i] : 0;
                const localX = pool.x[i] - spawnColumnX;
                const columnPull = Math.min(95, Math.max(-95, -localX * 1.45));
                const flicker = Math.sin((pool.age[i] * 18) + (pool.seed[i] * 80)) * (32 + (20 * (1 - lifeT)));
                const buoyancyBoost = (88 * (1 - lifeT)) + 30;
                pool.vx[i] += (columnPull + flicker) * dt;
                pool.vy[i] += buoyancyBoost * dt;
            }

            pool.vx[i] *= dragFactor;
            pool.vy[i] *= dragFactor;
            pool.x[i] += pool.vx[i] * dt;
            pool.y[i] += pool.vy[i] * dt;
        }

        system.emittedParticles = pool.liveCount;
        return pool.liveCount;
    }

    /**
     * Draw a line on a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {PenAttributes} penAttributes - how the line should be drawn.
     * @param {number} x0 - the X coordinate of the beginning of the line.
     * @param {number} y0 - the Y coordinate of the beginning of the line.
     * @param {number} x1 - the X coordinate of the end of the line.
     * @param {number} y1 - the Y coordinate of the end of the line.
     */
    penLine (penSkinID, penAttributes, x0, y0, x1, y1) {
        this.dirty = true;
        this._syncPenDrawablesToCamera();
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        const lastCamera = this._getPenLastCamera(penSkinID);
        const p0 = this._cameraLockedPen ? [x0 - lastCamera.x, y0 - lastCamera.y] : [x0, y0];
        const p1 = this._cameraLockPenPoint(x1, y1);
        skin.drawLine(penAttributes, p0[0], p0[1], p1[0], p1[1]);
        this._setPenLastCamera(penSkinID, this.cameraState.x, this.cameraState.y);
    }

    /**
     * Stamp a Drawable onto a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {int} stampID - the unique ID of the Drawable to use as the stamp.
     */
    penStamp (penSkinID, stampID) {
        const stampDrawable = this._allDrawables[stampID];
        if (
            !stampDrawable ||
            !stampDrawable.skin ||
            !stampDrawable.skin.isMetricsReady()
        ) {
            return;
        }

        const bounds = stampDrawable.getFastBounds();
        // Ideally we wouldn't need to check offscreenTouching at all here, but the camera extensions
        // do too many crazy things to risk changing this control flow.
        if (!this.offscreenTouching) {
            bounds.clamp(this._xLeft, this._xRight, this._yBottom, this._yTop);
        }
        if (bounds.width === 0 || bounds.height === 0) {
            return;
        }

        this._doExitDrawRegion();

        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];

        const gl = this._gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, skin._framebuffer.framebuffer);

        // Limit size of viewport to the bounds around the stamp Drawable and create the projection matrix for the draw.
        // TW: We upscale the "stage space" to "screen space" and then snap the coordinates so that tiled projects
        // don't have seems between sprites.
        const quality = skin.renderQuality;
        bounds.left *= quality;
        bounds.right *= quality;
        bounds.top *= quality;
        bounds.bottom *= quality;
        bounds.snapToInt();
        gl.viewport(
            (this._nativeSize[0] * 0.5 * quality) + bounds.left,
            (this._nativeSize[1] * 0.5 * quality) - bounds.top,
            bounds.width,
            bounds.height
        );
        const projection = twgl.m4.ortho(
            // TW: We have to convert the snapped "screen-space" back to "stage-space" for rendering.
            bounds.left / quality,
            bounds.right / quality,
            bounds.top / quality,
            bounds.bottom / quality,
            -1,
            1,
            this._stampProjection
        );

        // Draw the stamped sprite onto the PenSkin's framebuffer.
        this._drawThese([stampID], ShaderManager.DRAW_MODE.default, projection, {
            ignoreVisibility: true,
            framebufferWidth: this._nativeSize[0] * quality,
            framebufferHeight: this._nativeSize[1] * quality
        });
        skin._silhouetteDirty = true;
        this.dirty = true;
    }

    /* ******
     * Truly internal functions: these support the functions above.
     ********/

    /**
     * Build geometry (vertex and index) buffers.
     * @private
     */
    _createGeometry () {
        const quad = {
            a_position: {
                numComponents: 2,
                data: [
                    -0.5, -0.5,
                    0.5, -0.5,
                    -0.5, 0.5,
                    -0.5, 0.5,
                    0.5, -0.5,
                    0.5, 0.5
                ]
            },
            a_texCoord: {
                numComponents: 2,
                data: [
                    1, 0,
                    0, 0,
                    1, 1,
                    1, 1,
                    0, 0,
                    0, 1
                ]
            }
        };
        this._bufferInfo = twgl.createBufferInfoFromArrays(this._gl, quad);
    }

    /**
     * Respond to a change in the "native" rendering size. The native size is used by buffers which are fixed in size
     * regardless of the size of the main render target. This includes the buffers used for queries such as picking and
     * color-touching. The fixed size allows (more) consistent behavior across devices and presentation modes.
     * @param {object} event - The change event.
     * @private
     */
    onNativeSizeChanged (event) {
        this.dirty = true;
        const [width, height] = event.newSize;

        const gl = this._gl;
        const attachments = [
            {format: gl.RGBA},
            {format: gl.DEPTH_STENCIL}
        ];

        if (!this._pickBufferInfo) {
            this._pickBufferInfo = twgl.createFramebufferInfo(gl, attachments, MAX_TOUCH_SIZE[0], MAX_TOUCH_SIZE[1]);
        }

        /** @todo should we create this on demand to save memory? */
        // A 480x360 32-bpp buffer is 675 KiB.
        if (this._queryBufferInfo) {
            twgl.resizeFramebufferInfo(gl, this._queryBufferInfo, attachments, width, height);
        } else {
            this._queryBufferInfo = twgl.createFramebufferInfo(gl, attachments, width, height);
        }
    }

    /**
     * Enter a draw region.
     *
     * A draw region is where multiple draw operations are performed with the
     * same GL state. WebGL performs poorly when it changes state like blend
     * mode. Marking a collection of state values as a "region" the renderer
     * can skip superfluous extra state calls when it is already in that
     * region. Since one region may be entered from within another a exit
     * handle can also be registered that is called when a new region is about
     * to be entered to restore a common inbetween state.
     *
     * @param {any} regionId - id of the region to enter
     * @param {function} enter - handle to call when first entering a region
     * @param {function} exit - handle to call when leaving a region
     */
    enterDrawRegion (regionId, enter = regionId.enter, exit = regionId.exit) {
        if (this._regionId !== regionId) {
            this._doExitDrawRegion();
            this._regionId = regionId;
            enter();
            this._exitRegion = exit;
        }
    }

    /**
     * Forcefully exit the current region returning to a common inbetween GL
     * state.
     */
    _doExitDrawRegion () {
        if (this._exitRegion !== null) {
            this._exitRegion();
        }
        this._exitRegion = null;
        this._regionId = null;
    }

    /**
     * Draw a set of Drawables, by drawable ID
     * @param {Array<int>} drawables The Drawable IDs to draw, possibly this._drawList.
     * @param {ShaderManager.DRAW_MODE} drawMode Draw normally, silhouette, etc.
     * @param {module:twgl/m4.Mat4} projection The projection matrix to use.
     * @param {object} [opts] Options for drawing
     * @param {idFilterFunc} opts.filter An optional filter function.
     * @param {object.<string,*>} opts.extraUniforms Extra uniforms for the shaders.
     * @param {int} opts.effectMask Bitmask for effects to allow
     * @param {boolean} opts.ignoreVisibility Draw all, despite visibility (e.g. stamping, touching color)
     * @param {int} opts.framebufferWidth The width of the framebuffer being drawn onto. Defaults to "native" width
     * @param {int} opts.framebufferHeight The height of the framebuffer being drawn onto. Defaults to "native" height
     * @param {boolean} opts.skipPrivateSkins Do not draw private skins.
     * @private
     */
    _drawThese (drawables, drawMode, projection, opts = {}) {

        const gl = this._gl;
        let currentShader = null;
        let currentBlendMode = 'default';
        let currentBlendAmount = 100;
        const skipTargetBlend = !!opts._skipTargetBlend;
        const isSupportedBlendMode = mode => (
            mode === 'add' ||
            mode === 'multiply' ||
            mode === 'screen' ||
            mode === 'overlay' ||
            mode === 'subtract' ||
            mode === 'invert'
        );

        const applyBlendState = (mode, blendAmount) => {
            const normalizedAmount = Math.max(0, Math.min(1, blendAmount / 100));

            switch (mode) {
            case 'add':
                gl.blendEquation(gl.FUNC_ADD);
                gl.blendColor(0, 0, 0, normalizedAmount);
                gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE);
                break;
            case 'multiply':
                gl.blendEquation(gl.FUNC_ADD);
                gl.blendColor(0, 0, 0, 1);
                gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
                break;
            case 'screen':
                gl.blendEquation(gl.FUNC_ADD);
                gl.blendColor(0, 0, 0, normalizedAmount);
                gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_SRC_COLOR);
                break;
            case 'overlay':
                // Single-pass approximation; exact overlay needs framebuffer/shader composition.
                gl.blendEquation(gl.FUNC_ADD);
                gl.blendColor(0, 0, 0, normalizedAmount);
                gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_COLOR);
                break;
            case 'subtract':
                gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT);
                gl.blendColor(0, 0, 0, normalizedAmount);
                gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE);
                break;
            case 'invert':
                // Approximation in single-pass blending; true invert needs a framebuffer composition pass.
                gl.blendEquation(gl.FUNC_ADD);
                gl.blendColor(0, 0, 0, 1);
                gl.blendFunc(gl.ONE_MINUS_DST_COLOR, gl.ONE_MINUS_SRC_COLOR);
                break;
            default:
                gl.blendEquation(gl.FUNC_ADD);
                gl.blendColor(0, 0, 0, 1);
                gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                break;
            }
        };

        // Start each draw batch from normal alpha compositing.
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendColor(0, 0, 0, 1);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        const framebufferSpaceScaleDiffers = (
            'framebufferWidth' in opts && 'framebufferHeight' in opts &&
            opts.framebufferWidth !== this._nativeSize[0] && opts.framebufferHeight !== this._nativeSize[1]
        );

        const numDrawables = drawables.length;
        for (let drawableIndex = 0; drawableIndex < numDrawables; ++drawableIndex) {
            const drawableID = drawables[drawableIndex];
            let drawableBlendMode = 'default';
            let drawableBlendAmount = 100;
            let targetBlendConfigs = [];

            // If we have a filter, check whether the ID fails
            if (opts.filter && !opts.filter(drawableID)) continue;

            const drawable = this._allDrawables[drawableID];
            if (!drawable) {
                continue;
            }
            /** @todo check if drawable is inside the viewport before anything else */

            if (drawMode === ShaderManager.DRAW_MODE.default) {
                const requestedMode = typeof opts._forceBlendMode === 'string' ? opts._forceBlendMode : (drawable.blendMode || 'default');
                const requestedAmount = Number.isFinite(opts._forceBlendAmount) ?
                    opts._forceBlendAmount :
                    (Number.isFinite(drawable.blendAmount) ? drawable.blendAmount : 100);
                const blendAmount = Math.max(0, Math.min(200, requestedAmount));
                const rawTargetConfigs = Array.isArray(drawable.blendTargetConfigs) ? drawable.blendTargetConfigs : [];
                const supportedMode = isSupportedBlendMode(requestedMode) ? requestedMode : 'default';

                drawableBlendMode = supportedMode;
                drawableBlendAmount = blendAmount;
                targetBlendConfigs = rawTargetConfigs
                    .map(config => {
                        const mode = config && typeof config.mode === 'string' ? config.mode : supportedMode;
                        const normalizedConfig = {
                            drawableID: config && config.drawableID,
                            mode: isSupportedBlendMode(mode) ? mode : supportedMode
                        };

                        if (mode === 'effect') {
                            const effectValues = Object.create(null);

                            if (config && config.effects && typeof config.effects === 'object' && !Array.isArray(config.effects)) {
                                const effectNames = Object.keys(config.effects);
                                for (const effectName of effectNames) {
                                    const normalizedName = effectName.trim().toLowerCase();
                                    if (!Object.prototype.hasOwnProperty.call(ShaderManager.EFFECT_INFO, normalizedName)) continue;
                                    const amount = Number(config.effects[effectName]);
                                    if (!Number.isFinite(amount)) continue;
                                    effectValues[normalizedName] = amount;
                                }
                            } else {
                                const effectName = config && typeof config.effect === 'string'
                                    ? config.effect.trim().toLowerCase()
                                    : '';
                                if (effectName && Object.prototype.hasOwnProperty.call(ShaderManager.EFFECT_INFO, effectName)) {
                                    effectValues[effectName] = Number.isFinite(config.amount) ? config.amount : blendAmount;
                                }
                            }

                            if (Object.keys(effectValues).length > 0) {
                                normalizedConfig.mode = 'effect';
                                normalizedConfig.effects = effectValues;
                                normalizedConfig.keepSpriteVisible = !config || config.keepSpriteVisible !== false;
                            }
                        }

                        return normalizedConfig;
                    })
                    .filter(config => (
                        config.mode === 'effect' ||
                        (Number.isInteger(config.drawableID) && config.drawableID !== drawableID && !!this._allDrawables[config.drawableID])
                    ));

                if (supportedMode !== currentBlendMode || blendAmount !== currentBlendAmount) {
                    applyBlendState(supportedMode, blendAmount);

                    currentBlendMode = supportedMode;
                    currentBlendAmount = blendAmount;
                }
            }

            // Hidden drawables (e.g., by a "hide" block) are not drawn unless
            // the ignoreVisibility flag is used (e.g. for stamping or touchingColor).
            if (!drawable.getVisible() && !opts.ignoreVisibility) continue;

            // drawableScale is the "framebuffer-pixel-space" scale of the drawable, as percentages of the drawable's
            // "native size" (so 100 = same as skin's "native size", 200 = twice "native size").
            // If the framebuffer dimensions are the same as the stage's "native" size, there's no need to calculate it.
            const drawableScale = framebufferSpaceScaleDiffers ? [
                drawable.scale[0] * opts.framebufferWidth / this._nativeSize[0],
                drawable.scale[1] * opts.framebufferHeight / this._nativeSize[1]
            ] : drawable.scale;

            // Skip drawables with no skin.
            if (!drawable.skin) continue;

            // Skip private skins, if requested.
            if (opts.skipPrivateSkins && drawable.skin.private) continue;

            // Skip drawables with a skin that does not have a texture.
            if (!drawable.skin.getTexture(drawableScale)) continue;

            if (drawMode === ShaderManager.DRAW_MODE.default && !skipTargetBlend && targetBlendConfigs.length > 0) {
                const recursiveOptsBase = Object.assign({}, opts, {
                    _skipTargetBlend: true,
                    filter: null
                });

                const effectTargetConfigs = targetBlendConfigs.filter(config => config.mode === 'effect' && config.effects);
                const keepSpriteVisible = effectTargetConfigs.every(config => config.keepSpriteVisible !== false);
                if (effectTargetConfigs.length > 0) {
                    const combinedEffects = Object.create(null);
                    for (const config of effectTargetConfigs) {
                        const effectNames = Object.keys(config.effects);
                        for (const effectName of effectNames) {
                            combinedEffects[effectName] = Number(config.effects[effectName]);
                        }
                    }
                    const behindDrawableIDs = drawables
                        .slice(0, drawableIndex)
                        .filter(id => id !== drawableID && !!this._allDrawables[id]);

                    const renderableBehindDrawableIDs = behindDrawableIDs.filter(id => {
                        const candidate = this._allDrawables[id];
                        if (!candidate) return false;
                        if (!candidate.getVisible() && !recursiveOptsBase.ignoreVisibility) return false;
                        if (!candidate.skin) return false;
                        if (recursiveOptsBase.skipPrivateSkins && candidate.skin.private) return false;

                        const candidateScale = framebufferSpaceScaleDiffers ? [
                            candidate.scale[0] * opts.framebufferWidth / this._nativeSize[0],
                            candidate.scale[1] * opts.framebufferHeight / this._nativeSize[1]
                        ] : candidate.scale;

                        return !!candidate.skin.getTexture(candidateScale);
                    });

                    const hasBehindDrawables = renderableBehindDrawableIDs.length > 0;
                    const effectFreeMaskOpts = Object.assign({}, recursiveOptsBase, {
                        effectMask: 0
                    });

                    gl.clearStencil(0);
                    gl.clear(gl.STENCIL_BUFFER_BIT);
                    gl.enable(gl.STENCIL_TEST);
                    gl.stencilMask(0xFF);
                    gl.stencilFunc(gl.ALWAYS, 1, 0xFF);
                    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);

                    gl.colorMask(false, false, false, false);
                    this._drawThese([drawableID], ShaderManager.DRAW_MODE.silhouette, projection, effectFreeMaskOpts);
                    gl.colorMask(true, true, true, true);

                    gl.stencilMask(0x00);
                    gl.stencilFunc(gl.EQUAL, 1, 0xFF);
                    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);

                    if (keepSpriteVisible) {
                        // Underlay mode: render effected-behind content in the silhouette region
                        // without replacing the already rendered scene.
                        if (hasBehindDrawables) {
                            this._drawThese(renderableBehindDrawableIDs, ShaderManager.DRAW_MODE.default, projection, Object.assign({}, recursiveOptsBase, {
                                _forceBlendMode: 'default',
                                _forceBlendAmount: 100,
                                _forceEffectOverrides: combinedEffects
                            }));
                        }
                    } else {
                        // Replace mode: replace silhouette region with effected-behind content.
                        gl.blendEquation(gl.FUNC_ADD);
                        gl.blendColor(0, 0, 0, 1);
                        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
                        this._drawThese([drawableID], ShaderManager.DRAW_MODE.silhouette, projection, effectFreeMaskOpts);

                        gl.blendEquation(gl.FUNC_ADD);
                        gl.blendColor(0, 0, 0, 1);
                        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                        currentBlendMode = 'default';
                        currentBlendAmount = 100;

                        this.enterDrawRegion(this._backgroundDrawRegionId);
                        twgl.setUniforms(this._shaderManager.getShader(ShaderManager.DRAW_MODE.background, 0), {
                            u_backgroundColor: this._backgroundColor4f
                        });
                        twgl.drawBufferInfo(gl, this._bufferInfo, gl.TRIANGLES);

                        if (hasBehindDrawables) {
                            this._drawThese(renderableBehindDrawableIDs, ShaderManager.DRAW_MODE.default, projection, Object.assign({}, recursiveOptsBase, {
                                _forceBlendMode: 'default',
                                _forceBlendAmount: 100,
                                _forceEffectOverrides: combinedEffects
                            }));
                        }
                    }

                    gl.disable(gl.STENCIL_TEST);
                    gl.stencilMask(0xFF);
                }

                const blendTargetConfigs = targetBlendConfigs.filter(config => config.mode !== 'effect');
                if (blendTargetConfigs.length === 0) {
                    if (!keepSpriteVisible) {
                        continue;
                    }

                    // Effect underlay pass temporarily restores default blending.
                    // Re-apply this drawable's blend mode so the normal draw below uses it.
                    if (drawableBlendMode !== currentBlendMode || drawableBlendAmount !== currentBlendAmount) {
                        applyBlendState(drawableBlendMode, drawableBlendAmount);
                        currentBlendMode = drawableBlendMode;
                        currentBlendAmount = drawableBlendAmount;
                    }
                } else {
                    const uniqueTargetIDs = [];
                    for (const config of blendTargetConfigs) {
                        if (!uniqueTargetIDs.includes(config.drawableID)) {
                            uniqueTargetIDs.push(config.drawableID);
                        }
                    }

                    gl.clearStencil(0);
                    gl.clear(gl.STENCIL_BUFFER_BIT);
                    gl.enable(gl.STENCIL_TEST);
                    gl.stencilMask(0xFF);
                    gl.stencilFunc(gl.ALWAYS, 1, 0xFF);
                    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);

                    gl.colorMask(false, false, false, false);
                    this._drawThese(uniqueTargetIDs, ShaderManager.DRAW_MODE.silhouette, projection, recursiveOptsBase);
                    gl.colorMask(true, true, true, true);

                    // Fallback/default mode: applies to pixels not covered by accounted targets.
                    gl.stencilMask(0x00);
                    gl.stencilFunc(gl.NOTEQUAL, 1, 0xFF);
                    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
                    if (keepSpriteVisible) {
                        if (drawableBlendMode !== 'default') {
                            this._drawThese([drawableID], ShaderManager.DRAW_MODE.default, projection, Object.assign({}, recursiveOptsBase, {
                                _forceBlendMode: 'default',
                                _forceBlendAmount: 100
                            }));
                        }
                        this._drawThese([drawableID], ShaderManager.DRAW_MODE.default, projection, Object.assign({}, recursiveOptsBase, {
                            _forceBlendMode: drawableBlendMode,
                            _forceBlendAmount: drawableBlendAmount
                        }));
                    }

                    // Target-specific mode overrides: apply per target overlap.
                    for (const config of blendTargetConfigs) {
                        gl.clearStencil(0);
                        gl.clear(gl.STENCIL_BUFFER_BIT);
                        gl.stencilMask(0xFF);
                        gl.stencilFunc(gl.ALWAYS, 1, 0xFF);
                        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);

                        gl.colorMask(false, false, false, false);
                        this._drawThese([config.drawableID], ShaderManager.DRAW_MODE.silhouette, projection, recursiveOptsBase);
                        gl.colorMask(true, true, true, true);

                        gl.stencilMask(0x00);
                        gl.stencilFunc(gl.EQUAL, 1, 0xFF);
                        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);

                        if (keepSpriteVisible) {
                            if (config.mode !== 'default') {
                                this._drawThese([drawableID], ShaderManager.DRAW_MODE.default, projection, Object.assign({}, recursiveOptsBase, {
                                    _forceBlendMode: 'default',
                                    _forceBlendAmount: 100
                                }));
                            }

                            this._drawThese([drawableID], ShaderManager.DRAW_MODE.default, projection, Object.assign({}, recursiveOptsBase, {
                                _forceBlendMode: config.mode,
                                _forceBlendAmount: drawableBlendAmount
                            }));
                        }
                    }

                    gl.disable(gl.STENCIL_TEST);
                    gl.stencilMask(0xFF);
                    continue;
                }
            }

            const uniforms = {};

            let effectBits = drawable.enabledEffects;
            const forceEffectOverrides = (drawMode === ShaderManager.DRAW_MODE.default && opts._forceEffectOverrides) || null;
            if (forceEffectOverrides) {
                effectBits = 0;
                const overrideNames = Object.keys(forceEffectOverrides);
                for (const effectName of overrideNames) {
                    const effectInfo = ShaderManager.EFFECT_INFO[effectName];
                    if (!effectInfo) continue;

                    const rawValue = Number(forceEffectOverrides[effectName]);
                    if (rawValue) {
                        effectBits |= effectInfo.mask;
                    } else {
                        effectBits &= ~effectInfo.mask;
                    }
                }
            }
            effectBits &= Object.prototype.hasOwnProperty.call(opts, 'effectMask') ? opts.effectMask : effectBits;
            const newShader = this._shaderManager.getShader(drawMode, effectBits);

            // Manually perform region check. Do not create functions inside a
            // loop.
            if (this._regionId !== newShader) {
                this._doExitDrawRegion();
                this._regionId = newShader;

                currentShader = newShader;
                gl.useProgram(currentShader.program);
                twgl.setBuffersAndAttributes(gl, currentShader, this._bufferInfo);
                Object.assign(uniforms, {
                    u_projectionMatrix: projection
                });
            }

            Object.assign(uniforms,
                drawable.skin.getUniforms(drawableScale),
                drawable.getUniforms());

            if (forceEffectOverrides) {
                const overrideNames = Object.keys(forceEffectOverrides);
                for (const effectName of overrideNames) {
                    const effectInfo = ShaderManager.EFFECT_INFO[effectName];
                    if (!effectInfo) continue;
                    uniforms[effectInfo.uniformName] = effectInfo.converter(Number(forceEffectOverrides[effectName]));
                }
            }

            if (drawable.clipMaskSkin) {
                const maskDrawable = drawable.clipMaskSourceDrawable || drawable;
                const maskDrawableScale = framebufferSpaceScaleDiffers ? [
                    maskDrawable.scale[0] * opts.framebufferWidth / this._nativeSize[0],
                    maskDrawable.scale[1] * opts.framebufferHeight / this._nativeSize[1]
                ] : maskDrawable.scale;
                const maskUniforms = maskDrawable.getUniforms();
                const maskSkinUniforms = drawable.clipMaskSkin.getUniforms(maskDrawableScale, maskDrawable);
                const maskEffects = maskDrawable.enabledEffects;
                const maskTexture = drawable.clipMaskSkin.getTexture(maskDrawableScale);
                uniforms.u_maskSkin = maskTexture;
                uniforms.u_hasMask = maskTexture ? 1 : 0;
                uniforms.u_maskEnableFisheye = (maskEffects & ShaderManager.EFFECT_INFO.fisheye.mask) ? 1 : 0;
                uniforms.u_maskEnableWhirl = (maskEffects & ShaderManager.EFFECT_INFO.whirl.mask) ? 1 : 0;
                uniforms.u_maskEnablePixelate = (maskEffects & ShaderManager.EFFECT_INFO.pixelate.mask) ? 1 : 0;
                uniforms.u_maskEnableMosaic = (maskEffects & ShaderManager.EFFECT_INFO.mosaic.mask) ? 1 : 0;
                uniforms.u_maskEnableGhost = (maskEffects & ShaderManager.EFFECT_INFO.ghost.mask) ? 1 : 0;
                uniforms.u_maskFisheye = maskUniforms.u_fisheye;
                uniforms.u_maskWhirl = maskUniforms.u_whirl;
                uniforms.u_maskPixelate = maskUniforms.u_pixelate;
                uniforms.u_maskMosaic = maskUniforms.u_mosaic;
                uniforms.u_maskGhost = maskUniforms.u_ghost;
                uniforms.u_maskSkinSize = maskSkinUniforms.u_skinSize;
            } else {
                uniforms.u_hasMask = 0;
                uniforms.u_maskEnableFisheye = 0;
                uniforms.u_maskEnableWhirl = 0;
                uniforms.u_maskEnablePixelate = 0;
                uniforms.u_maskEnableMosaic = 0;
                uniforms.u_maskEnableGhost = 0;
                uniforms.u_maskFisheye = 1;
                uniforms.u_maskWhirl = 0;
                uniforms.u_maskPixelate = 10;
                uniforms.u_maskMosaic = 1;
                uniforms.u_maskGhost = 1;
                uniforms.u_maskSkinSize = [1, 1];
            }

            const sceneViewportSkin = drawable.useSceneViewportTexture && Number.isInteger(this._sceneViewportSkinId) ?
                this._allSkins[this._sceneViewportSkinId] : null;
            const viewportSkin = sceneViewportSkin || drawable.viewportSkin;

            if (viewportSkin) {
                const viewportSkinUniforms = viewportSkin.getUniforms(drawableScale, drawable);
                const viewportTexture = viewportSkin.getTexture(drawableScale);
                uniforms.u_viewportSkin = viewportTexture;
                uniforms.u_hasViewportSkin = viewportTexture ? 1 : 0;
                uniforms.u_viewportSkinSize = viewportSkinUniforms.u_skinSize;
                uniforms.u_viewportFlipY = viewportSkin instanceof ViewportSkin ? 1 : 0;
            } else {
                uniforms.u_hasViewportSkin = 0;
                uniforms.u_viewportSkinSize = [1, 1];
                uniforms.u_viewportFlipY = 0;
            }

            // Apply extra uniforms after the Drawable's, to allow overwriting.
            if (opts.extraUniforms) {
                Object.assign(uniforms, opts.extraUniforms);
            }

            if (uniforms.u_skin) {
                twgl.setTextureParameters(
                    gl, uniforms.u_skin, {
                        minMag: drawable.skin.useNearest(drawableScale, drawable) ? gl.NEAREST : gl.LINEAR
                    }
                );
            }

            if (uniforms.u_maskSkin) {
                const maskDrawable = drawable.clipMaskSourceDrawable || drawable;
                const maskDrawableScale = framebufferSpaceScaleDiffers ? [
                    maskDrawable.scale[0] * opts.framebufferWidth / this._nativeSize[0],
                    maskDrawable.scale[1] * opts.framebufferHeight / this._nativeSize[1]
                ] : maskDrawable.scale;
                twgl.setTextureParameters(
                    gl, uniforms.u_maskSkin, {
                        minMag: drawable.clipMaskSkin.useNearest(maskDrawableScale, maskDrawable) ? gl.NEAREST : gl.LINEAR
                    }
                );
            }

            if (uniforms.u_viewportSkin) {
                twgl.setTextureParameters(
                    gl, uniforms.u_viewportSkin, {
                        minMag: viewportSkin.useNearest(drawableScale, drawable) ? gl.NEAREST : gl.LINEAR
                    }
                );
            }

            twgl.setUniforms(currentShader, uniforms);
            twgl.drawBufferInfo(gl, this._bufferInfo, gl.TRIANGLES);
        }

        this._regionId = null;
    }

    /**
     * Get the convex hull points for a particular Drawable.
     * To do this, calculate it based on the drawable's Silhouette.
     * @param {int} drawableID The Drawable IDs calculate convex hull for.
     * @return {Array<Array<number>>} points Convex hull points, as [[x, y], ...]
     */
    _getConvexHullPointsForDrawable (drawableID) {
        const drawable = this._allDrawables[drawableID];

        const [width, height] = drawable.skin.size;
        // No points in the hull if invisible or size is 0.
        if (!drawable.getVisible() || width === 0 || height === 0) {
            return [];
        }

        drawable.updateCPURenderAttributes();

        /**
         * Return the determinant of two vectors, the vector from A to B and the vector from A to C.
         *
         * The determinant is useful in this case to know if AC is counter-clockwise from AB.
         * A positive value means that AC is counter-clockwise from AB. A negative value means AC is clockwise from AB.
         *
         * @param {Float32Array} A A 2d vector in space.
         * @param {Float32Array} B A 2d vector in space.
         * @param {Float32Array} C A 2d vector in space.
         * @return {number} Greater than 0 if counter clockwise, less than if clockwise, 0 if all points are on a line.
         */
        const determinant = function (A, B, C) {
            // AB = B - A
            // AC = C - A
            // det (AB BC) = AB0 * AC1 - AB1 * AC0
            return (((B[0] - A[0]) * (C[1] - A[1])) - ((B[1] - A[1]) * (C[0] - A[0])));
        };

        // This algorithm for calculating the convex hull somewhat resembles the monotone chain algorithm.
        // The main difference is that instead of sorting the points by x-coordinate, and y-coordinate in case of ties,
        // it goes through them by y-coordinate in the outer loop and x-coordinate in the inner loop.
        // This gives us "left" and "right" hulls, whereas the monotone chain algorithm gives "top" and "bottom" hulls.
        // Adapted from https://github.com/LLK/scratch-flash/blob/dcbeeb59d44c3be911545dfe54d46a32404f8e69/src/scratch/ScratchCostume.as#L369-L413

        const leftHull = [];
        const rightHull = [];

        // While convex hull algorithms usually push and pop values from the list of hull points,
        // here, we keep indices for the "last" point in each array. Any points past these indices are ignored.
        // This is functionally equivalent to pushing and popping from a "stack" of hull points.
        let leftEndPointIndex = -1;
        let rightEndPointIndex = -1;

        const _pixelPos = twgl.v3.create();
        const _effectPos = twgl.v3.create();

        let currentPoint;

        // *Not* Scratch Space-- +y is bottom
        // Loop over all rows of pixels, starting at the top
        for (let y = 0; y < height; y++) {
            _pixelPos[1] = y / height;

            // We start at the leftmost point, then go rightwards until we hit an opaque pixel
            let x = 0;
            for (; x < width; x++) {
                _pixelPos[0] = x / width;
                EffectTransform.transformPoint(drawable, _pixelPos, _effectPos);
                if (drawable.skin.isTouchingLinear(_effectPos)) {
                    currentPoint = [x, y];
                    break;
                }
            }

            // If we managed to loop all the way through, there are no opaque pixels on this row. Go to the next one
            if (x >= width) {
                continue;
            }

            // Because leftEndPointIndex is initialized to -1, this is skipped for the first two rows.
            // It runs only when there are enough points in the left hull to make at least one line.
            // If appending the current point to the left hull makes a counter-clockwise turn,
            // we want to append the current point. Otherwise, we decrement the index of the "last" hull point until the
            // current point makes a counter-clockwise turn.
            // This decrementing has the same effect as popping from the point list, but is hopefully faster.
            while (leftEndPointIndex > 0) {
                if (determinant(leftHull[leftEndPointIndex], leftHull[leftEndPointIndex - 1], currentPoint) > 0) {
                    break;
                } else {
                    // leftHull.pop();
                    --leftEndPointIndex;
                }
            }

            // This has the same effect as pushing to the point list.
            // This "list head pointer" coding style leaves excess points dangling at the end of the list,
            // but that doesn't matter; we simply won't copy them over to the final hull.

            // leftHull.push(currentPoint);
            leftHull[++leftEndPointIndex] = currentPoint;

            // Now we repeat the process for the right side, looking leftwards for a pixel.
            for (x = width - 1; x >= 0; x--) {
                _pixelPos[0] = x / width;
                EffectTransform.transformPoint(drawable, _pixelPos, _effectPos);
                if (drawable.skin.isTouchingLinear(_effectPos)) {
                    currentPoint = [x, y];
                    break;
                }
            }

            // Because we're coming at this from the right, it goes clockwise this time.
            while (rightEndPointIndex > 0) {
                if (determinant(rightHull[rightEndPointIndex], rightHull[rightEndPointIndex - 1], currentPoint) < 0) {
                    break;
                } else {
                    --rightEndPointIndex;
                }
            }

            rightHull[++rightEndPointIndex] = currentPoint;
        }

        // Start off "hullPoints" with the left hull points.
        const hullPoints = leftHull;
        // This is where we get rid of those dangling extra points.
        hullPoints.length = leftEndPointIndex + 1;
        // Add points from the right side in reverse order so all points are ordered clockwise.
        for (let j = rightEndPointIndex; j >= 0; --j) {
            hullPoints.push(rightHull[j]);
        }

        // Simplify boundary points using hull.js.
        // TODO: Remove this; this algorithm already generates convex hulls.
        return hull(hullPoints, Infinity);
    }

    /**
     * Sample a "final" color from an array of drawables at a given scratch space.
     * Will blend any alpha values with the drawables "below" it.
     * @param {twgl.v3} vec Scratch Vector Space to sample
     * @param {Array<Drawables>} drawables A list of drawables with the "top most"
     *              drawable at index 0
     * @param {Uint8ClampedArray} dst The color3b space to store the answer in.
     * @return {Uint8ClampedArray} The dst vector with everything blended down.
     */
    sampleColor4b (vec, drawables, dst) {
        dst = dst || new Uint8ClampedArray(4);
        dst[0] = 0;
        dst[1] = 0;
        dst[2] = 0;
        // dst[3] is set at the end

        let blendAlpha = 1;
        for (let index = 0; blendAlpha !== 0 && index < drawables.length; index++) {
            /*
            if (left > vec[0] || right < vec[0] ||
                bottom > vec[1] || top < vec[0]) {
                continue;
            }
            */
            Drawable.sampleColor4b(vec, drawables[index].drawable, __blendColor);
            // Equivalent to gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
            dst[0] += __blendColor[0] * blendAlpha;
            dst[1] += __blendColor[1] * blendAlpha;
            dst[2] += __blendColor[2] * blendAlpha;
            blendAlpha *= (1 - (__blendColor[3] / 255));
        }
        // Backdrop could be transparent, so we need to go to the background color of the
        // draw scene as a fallback if drawables are transparent.
        dst[0] += 255 * this._backgroundColor4f[0] * blendAlpha;
        dst[1] += 255 * this._backgroundColor4f[1] * blendAlpha;
        dst[2] += 255 * this._backgroundColor4f[2] * blendAlpha;
        blendAlpha *= 1 - this._backgroundColor4f[3];
        dst[3] = 255 * (1 - blendAlpha);
        return dst;
    }

    /**
     * @callback RenderWebGL#snapshotCallback
     * @param {string} dataURI Data URI of the snapshot of the renderer
     */

    /**
     * @param {snapshotCallback} callback Function called in the next frame with the snapshot data
     */
    requestSnapshot (callback) {
        this.dirty = true;
        this._snapshotCallbacks.push(callback);
    }

    /**
     * Update the list of custom fonts. These fonts will be added to the DOM.
     * SEURITY CONSIDERATIONS: It is the caller's responsibility to ensure that the @font-face
     * statements do not contain malicious styles.
     * @param {Record<string, string>} customFonts Maps full font families (with fallbacks) to @font-face statements.
     * @returns {Promise<unknown>} Resolves when the fonts are ready to use. Never rejects.
     */
    setCustomFonts (customFonts) {
        this.customFonts = customFonts;
        const css = Object.values(customFonts).join('\n');

        if (css.length) {
            if (!this._customFontStyles) {
                this._customFontStyles = document.createElement('style');
                this._customFontStyles.className = 'renderer-custom-fonts';
                document.head.appendChild(this._customFontStyles);
            }
            this._customFontStyles.textContent = css;
        } else if (this._customFontStyles) {
            this._customFontStyles.remove();
            this._customFontStyles = null;
        }

        // Even when a font is from a data: URI, some browsers won't actually prepare it for
        // rendering until it is used at least once, causing the fallback font to be used the
        // first time. We want to avoid that, so we'll ask the browser to load them right away.
        if (
            typeof document === 'object' &&
            typeof document.fonts === 'object' &&
            typeof document.fonts.load === 'function'
        ) {
            const families = Object.keys(customFonts);
            return Promise.all(families.map(family => document.fonts.load(`12px ${family}`).catch(() => {})));
        }
        return Promise.resolve();
    }
}

// :3
RenderWebGL.prototype.canHazPixels = RenderWebGL.prototype.extractDrawableScreenSpace;

/**
 * Values for setUseGPU()
 * @enum {string}
 */
RenderWebGL.UseGpuModes = {
    /**
     * Heuristically decide whether to use the GPU path, the CPU path, or a dynamic mixture of the two.
     */
    Automatic: 'Automatic',

    /**
     * Always use the GPU path.
     */
    ForceGPU: 'ForceGPU',

    /**
     * Always use the CPU path.
     */
    ForceCPU: 'ForceCPU'
};

/**
 * WebGL powerPreference used for future RenderWebGL instances.
 * The power preference of a renderer cannot be changed after instantiation.
 * @type {'default'|'high-performance'|'low-power'}
 */
RenderWebGL.powerPreference = 'default';

module.exports = RenderWebGL;
