const { assertProjectBoundary } = require('./partner-project-policy');
// Distance to each polygon edge in a local tangent plane, in metres.
function boundaryStatus(project, point, tolerance = 20) {
  const status = assertProjectBoundary(project, point);
  if (status !== 'outside') return status;
  const boundary = project.boundary;
  const vertices = boundary.vertices;
  if (Array.isArray(vertices) && vertices.length >= 3) {
    const rad = Math.PI / 180, radius = 6371008.8;
    const scaleX = radius * rad * Math.cos(point.latitude * rad), scaleY = radius * rad;
    const xy = p => [(p.longitude - point.longitude) * scaleX, (p.latitude - point.latitude) * scaleY];
    for (let i = 0; i < vertices.length; i++) {
      const [ax, ay] = xy(vertices[i]), [bx, by] = xy(vertices[(i + 1) % vertices.length]);
      const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
      const t = length ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length)) : 0;
      if (Math.hypot(ax + t * dx, ay + t * dy) <= tolerance) return 'inside';
    }
    return 'outside';
  }
  const rad = Math.PI / 180, a = boundary.center, r = 6371008.8;
  const h = Math.sin((point.latitude-a.latitude)*rad/2)**2 +
    Math.cos(a.latitude*rad)*Math.cos(point.latitude*rad)*Math.sin((point.longitude-a.longitude)*rad/2)**2;
  const distance = 2*r*Math.asin(Math.min(1, Math.sqrt(h)));
  return distance <= boundary.radiusMeters + tolerance ? 'inside' : 'outside';
}
module.exports = { boundaryStatus };
