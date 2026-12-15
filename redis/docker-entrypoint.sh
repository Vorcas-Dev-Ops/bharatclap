#!/bin/sh
set -e

# Generate the ACL file from the template, substituting the password.
# This runs before Redis starts, so the ACL file always has the correct password.
if [ -n "$REDIS_PASSWORD" ]; then
  sed "s/CHANGE_ME/${REDIS_PASSWORD}/g" /etc/redis/users.acl.template > /data/users.acl
  echo "[redis-entrypoint] ACL file generated with password from REDIS_PASSWORD env var"
else
  echo "[redis-entrypoint] WARNING: REDIS_PASSWORD is not set. Generating ACL without passwords."
  sed "s/CHANGE_ME//g" /etc/redis/users.acl.template > /data/users.acl
fi

# Start Redis with the config file
exec redis-server /etc/redis/redis.conf
