-- OpenStreetMap's address service refuses requests from the edge-function network but accepts the database's,
-- so the bouncie function asks for addresses through this. Server-only.
create extension if not exists http with schema extensions;
create or replace function public.geo_lookup(p_lat double precision, p_lon double precision)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r extensions.http_response; j jsonb;
begin
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT', '8');
  select * into r from extensions.http((
    'GET',
    format('https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=%s&lon=%s&zoom=18&addressdetails=1', p_lat, p_lon),
    array[extensions.http_header('User-Agent', 'PureWash-app/1.0 (fleet tracking; info@purewash.net)'), extensions.http_header('Accept-Language', 'en-US')],
    null, null)::extensions.http_request);
  if r.status <> 200 then return jsonb_build_object('status', r.status); end if;
  begin j := r.content::jsonb; exception when others then return jsonb_build_object('status', -1); end;
  return jsonb_build_object('status', 200, 'address', j->'address');
exception when others then
  return jsonb_build_object('status', -2, 'error', sqlerrm);
end $$;
revoke all on function public.geo_lookup(double precision, double precision) from public, anon, authenticated;
grant execute on function public.geo_lookup(double precision, double precision) to service_role;
