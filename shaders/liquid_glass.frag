#version 460 core
#include <flutter/runtime_effect.glsl>

uniform vec2 u_size;
uniform float u_corner_radius;
uniform float u_bezel_width;
uniform float u_refraction;
uniform float u_aberration;
uniform vec2 u_origin;
uniform vec2 u_surface_size;
uniform vec2 u_axis_x;
uniform vec2 u_axis_y;
uniform float u_saturation;
uniform sampler2D u_texture_input;

out vec4 frag_color;

float roundedBoxSdf(vec2 p, vec2 halfSize, float radius) {
  vec2 q = abs(p) - halfSize + vec2(radius);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - radius;
}

vec2 toSampleUv(vec2 texturePos, vec2 safeSize) {
  vec2 uv = clamp(texturePos, vec2(0.5), safeSize - 0.5) / safeSize;
#ifdef IMPELLER_TARGET_OPENGLES
  uv.y = 1.0 - uv.y;
#endif
  return uv;
}

vec4 saturateColor(vec4 color) {
  float luma = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 rgb = mix(vec3(luma), color.rgb, u_saturation);
  return vec4(clamp(rgb, vec3(0.0), vec3(color.a)), color.a);
}

void main() {
  vec2 safeSize = max(u_size, vec2(1.0));
  vec2 pos = FlutterFragCoord().xy;
  // The engine provides the backdrop texture extent, not the clipped widget
  // extent. Keep sampling in texture pixels and evaluate the SDF in local dp.
  vec2 delta = pos - u_origin;
  float det = u_axis_x.x * u_axis_y.y - u_axis_x.y * u_axis_y.x;
  if (abs(det) < 0.00001) {
    frag_color = texture(u_texture_input, toSampleUv(pos, safeSize));
    return;
  }
  vec2 localPos = vec2(delta.x * u_axis_y.y - delta.y * u_axis_y.x,
                       u_axis_x.x * delta.y - u_axis_x.y * delta.x) / det;
  vec2 halfSize = u_surface_size * 0.5;
  float r = min(u_corner_radius, min(halfSize.x, halfSize.y));
  vec2 centered = localPos - halfSize;

  float dist = roundedBoxSdf(centered, halfSize, r);
  float bw = max(u_bezel_width, 1.0);

  // 中心平坦区保持零形变采样，保证容器内部文字 100% 清晰锐利
  if (dist < -bw || dist > 0.5) {
    vec4 color = texture(u_texture_input, toSampleUv(pos, safeSize));
    frag_color = saturateColor(color);
    return;
  }

  // 解析法线（指向形状外缘），避免数值差分出现像素阶梯噪点
  vec2 q = abs(centered) - halfSize + vec2(r);
  vec2 maxQ = max(q, 0.0);
  vec2 localNormal = length(maxQ) > 0.0001
      ? normalize(maxQ)
      : (q.x > q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  vec2 normal = mat2(u_axis_x, u_axis_y) * (localNormal * sign(centered));

  // Liquid Glass v3.2 弯月面透镜剖面 + 菲涅尔边缘高光（中心保持零畸变）
  float x = clamp(-dist / bw, 0.0, 1.0);
  float t = 1.0 - x;
  float smoothBezel = t * t * (3.0 - 2.0 * t);
  float sphericalMeniscus = 1.0 - sqrt(max(0.0, (2.0 - x) * x));
  float curve = mix(smoothBezel, sphericalMeniscus, 0.45);

  vec2 baseShift = normal * (curve * u_refraction);
  vec2 caShift = normal * (curve * u_aberration);

  float rCh = texture(u_texture_input, toSampleUv(pos - baseShift - caShift, safeSize)).r;
  vec4 center = texture(u_texture_input, toSampleUv(pos - baseShift, safeSize));
  float bCh = texture(u_texture_input, toSampleUv(pos - baseShift + caShift, safeSize)).b;

  vec2 nDir = length(normal) > 0.0001 ? normalize(normal) : vec2(0.0, -1.0);
  vec2 keyDir = normalize(vec2(-0.62, -0.78));
  float rimMask = pow(t, 2.2);
  float keyGlow = clamp(dot(nDir, keyDir) * 0.5 + 0.5, 0.0, 1.0);
  float echoGlow = clamp(dot(nDir, -keyDir), 0.0, 1.0) * 0.35;
  float spec = (curve * 0.035 + rimMask * (keyGlow * 0.08 + echoGlow * 0.03)) * center.a;

  vec3 refracted = vec3(rCh, center.g, bCh) + vec3(spec);
  frag_color = saturateColor(vec4(refracted, center.a));
}
