# 3. The database. This follows the first two steps of bootstrap.sh, which main.tf puts in front of it.
install -d "$DRAFTMESH_DATA_DIR/db" "$DRAFTMESH_DATA_DIR/tls"

# PostgreSQL wants a certificate to encrypt with. Nobody checks who issued it. 70 is its user in the image.
if [ ! -s "$DRAFTMESH_DATA_DIR/tls/cert.pem" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -subj /CN=database -keyout "$DRAFTMESH_DATA_DIR/tls/key.pem" -out "$DRAFTMESH_DATA_DIR/tls/cert.pem" 2>/dev/null
fi
chown -R 70:70 "$DRAFTMESH_DATA_DIR/tls"
chmod 700 "$DRAFTMESH_DATA_DIR/tls"
chmod 600 "$DRAFTMESH_DATA_DIR/tls/key.pem"

# 4. Security fixes of the same major version, in the night to Sunday. The database stops for a few seconds.
cat > /etc/cron.d/deployer-data <<CRON
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * 0 root cd $PWD && docker compose pull -q && docker compose up -d && docker image prune -f >/dev/null
CRON
chmod 644 /etc/cron.d/deployer-data

# 5. Start it.
docker compose pull -q || die "could not download the database"
docker compose up -d --wait || die "could not start the database"
log "started the database"
