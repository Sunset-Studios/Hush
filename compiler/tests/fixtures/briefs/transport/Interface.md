Implement vec3 radiance(Scene *s, vec3 origin, vec3 dir) returning linear RGB for one camera sample. Choose the entire light transport algorithm. Use up to 12 bounces.
Scene query API (already defined):
float castRay(Scene *s, vec3 origin, vec3 dir) returns distance or -1 on miss. Directions must be normalized. On hit these getters read the most recent hit until the next castRay:
vec3 normal(Scene *s) outward unit normal
vec3 color(Scene *s) surface RGB
int material(Scene *s) 0 matte, 1 metal, 2 glass
float param(Scene *s) roughness or glass IOR
float rand01(Scene *s) uniform random in [0,1)
vec3 randomUnit(Scene *s) random unit vector

Behavior checks: [1,0] glass transmits and bends rays, [2,0] rays leave the glass, [3,0] some glass rays reflect, [4,0] metal reflects, [5,0] clay reflects, [6,0] clay casts both visibility and indirect rays from a common surface. The camera looks toward positive Z with Y up. Choose all lighting, sampling and scattering equations yourself.
