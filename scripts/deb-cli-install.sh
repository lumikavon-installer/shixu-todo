# /usr/local is managed by the administrator, not owned by the Debian package.
cli_link=/usr/local/bin/shixu-todo-cli
cli_target='/opt/${sanitizedProductName}/resources/cli/shixu-todo-cli'
mkdir -p /usr/local/bin || exit 1
if [ -L "$cli_link" ] && [ "$(readlink "$cli_link")" = "$cli_target" ]; then
    :
elif [ -L "$cli_link" ] && [ "$(readlink "$cli_link")" = '/opt/拾序/resources/cli/shixu-todo-cli' ]; then
    # Older installations used 拾序 as productName. Preserve that upgrade path.
    rm "$cli_link" && ln -s "$cli_target" "$cli_link" || exit 1
elif [ -e "$cli_link" ] || [ -L "$cli_link" ]; then
    echo "Cannot install shixu-todo-cli: $cli_link already exists" >&2
    exit 1
else
    ln -s "$cli_target" "$cli_link" || exit 1
fi
