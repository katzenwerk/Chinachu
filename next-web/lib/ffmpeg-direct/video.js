const VERTEX = `#version 300 es
out vec2 uv;
void main() {
    vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
    uv = vec2(corner.x, 1.0 - corner.y);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D yPlane, uPlane, vPlane;
uniform vec2 coefficients;
uniform bool fullRange;
uniform int field;
out vec4 color;

float samplePlane(sampler2D plane) {
    if (field < 0) return texture(plane, uv).r;
    float height = float(textureSize(plane, 0).y);
    float parity = min(float(field), height - 1.0);
    float line = (uv.y * height - 0.5 - parity) * 0.5;
    float last = floor((height - 1.0 - parity) * 0.5);
    float a = clamp(floor(line), 0.0, last) * 2.0 + parity;
    float b = clamp(floor(line) + 1.0, 0.0, last) * 2.0 + parity;
    return mix(texture(plane, vec2(uv.x, (a + 0.5) / height)).r,
               texture(plane, vec2(uv.x, (b + 0.5) / height)).r, fract(line));
}

void main() {
    float y = samplePlane(yPlane);
    vec2 chroma = vec2(samplePlane(uPlane), samplePlane(vPlane)) - 128.0 / 255.0;
    if (!fullRange) {
        y = (y - 16.0 / 255.0) * (255.0 / 219.0);
        chroma *= 255.0 / 224.0;
    }
    float kr = coefficients.x, kb = coefficients.y, kg = 1.0 - kr - kb;
    float r = y + 2.0 * (1.0 - kr) * chroma.y;
    float b = y + 2.0 * (1.0 - kb) * chroma.x;
    float g = (y - kr * r - kb * b) / kg;
    color = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}`;

// FFmpeg AVColorSpace values for the matrix families used here.
const MATRIX = {
    1: [0.2126, 0.0722], // BT.709
    4: [0.30, 0.11],    // FCC
    5: [0.299, 0.114],  // BT.470BG
    6: [0.299, 0.114],  // SMPTE 170M
    7: [0.212, 0.087],  // SMPTE 240M
    9: [0.2627, 0.0593], // BT.2020 non-constant luminance
};

function compile(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL2 シェーダー: ${message}`);
}

export class VideoRenderer {
    constructor(canvas) {
        this.canvas = canvas;
        const gl = canvas.getContext('webgl2', {alpha: false, antialias: false});
        if (!gl) throw new Error('この端末では WebGL2 を利用できません。');
        this.gl = gl;
        this.program = gl.createProgram();
        this.textures = [];
        const shaders = [];
        try {
            shaders.push(compile(gl, gl.VERTEX_SHADER, VERTEX));
            shaders.push(compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
            for (const shader of shaders) gl.attachShader(this.program, shader);
            gl.linkProgram(this.program);
            if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
                throw new Error(`WebGL2 リンク: ${gl.getProgramInfoLog(this.program)}`);
            }
            gl.useProgram(this.program);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            for (const [index, sampler] of ['yPlane', 'uPlane', 'vPlane'].entries()) {
                const texture = gl.createTexture();
                this.textures.push({texture, width: 0, height: 0});
                gl.activeTexture(gl.TEXTURE0 + index);
                gl.bindTexture(gl.TEXTURE_2D, texture);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.uniform1i(gl.getUniformLocation(this.program, sampler), index);
            }
            this.coefficients = gl.getUniformLocation(this.program, 'coefficients');
            this.fullRange = gl.getUniformLocation(this.program, 'fullRange');
            this.field = gl.getUniformLocation(this.program, 'field');
        } catch (error) {
            this.close();
            throw error;
        } finally {
            for (const shader of shaders) gl.deleteShader(shader);
        }
    }

    upload(frame) {
        const {gl, canvas} = this;
        const aspect = frame.width * frame.sar / frame.height;
        if (this.aspect !== aspect) {
            this.aspect = aspect;
            canvas.style.aspectRatio = String(aspect);
        }
        if (this.width !== frame.width || this.height !== frame.height) {
            this.width = frame.width;
            this.height = frame.height;
            canvas.width = frame.width;
            canvas.height = frame.height;
            gl.viewport(0, 0, canvas.width, canvas.height);
        }
        const matrix = MATRIX[frame.colorspace] || MATRIX[frame.height >= 720 ? 1 : 6];
        if (this.matrix !== matrix) {
            this.matrix = matrix;
            gl.uniform2fv(this.coefficients, matrix);
        }
        if (this.full !== frame.full) {
            this.full = frame.full;
            gl.uniform1i(this.fullRange, frame.full);
        }
        for (const [index, plane] of frame.planes.entries()) {
            const target = this.textures[index];
            const pixels = new Uint8Array(frame.buffer, plane.offset, plane.length);
            gl.activeTexture(gl.TEXTURE0 + index);
            gl.bindTexture(gl.TEXTURE_2D, target.texture);
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, plane.stride);
            if (target.width !== plane.width || target.height !== plane.height) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, plane.width, plane.height, 0,
                    gl.RED, gl.UNSIGNED_BYTE, pixels);
                target.width = plane.width;
                target.height = plane.height;
            } else {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
                    gl.RED, gl.UNSIGNED_BYTE, pixels);
            }
        }
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    }

    draw(field) {
        this.gl.uniform1i(this.field, field);
        this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
    }

    close() {
        const {gl, canvas} = this;
        if (!gl.isContextLost()) {
            for (const {texture} of this.textures) gl.deleteTexture(texture);
            gl.useProgram(null);
            gl.deleteProgram(this.program);
        }
        this.textures.length = 0;
        // Resizing releases the large default framebuffer. CSS keeps its layout.
        canvas.width = 1;
        canvas.height = 1;
    }
}
